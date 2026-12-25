'use strict';

var chai = require('chai');
var EventEmitter = require('events').EventEmitter;
var memdown = require('memdown');
var PouchDB = require('../../packages/node_modules/pouchdb-for-coverage');

var should = chai.should();
var dbCounter = 0;

function createDeferred() {
  var resolve;
  var reject;
  var promise = new Promise(function (res, rej) {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDbPair(label) {
  dbCounter++;
  var prefix = 'rep_abort_' + label + '_' + dbCounter + '_';
  var src = new PouchDB({ name: prefix + 'src', db: memdown });
  var dst = new PouchDB({ name: prefix + 'dst', db: memdown });
  return { src, dst };
}

function makeChangesHandle(promise, onCancel) {
  var ee = new EventEmitter();
  ee.then = promise.then.bind(promise);
  ee.catch = promise.catch.bind(promise);
  ee.cancel = onCancel || function () {};
  return ee;
}

function getAllDocIds(db) {
  return db.allDocs().then(function (res) {
    return res.rows.map(function (row) {
      return row.id;
    }).sort();
  });
}

function getCheckpointLastSeq(db, checkpointId) {
  if (!checkpointId) {
    return Promise.resolve(null);
  }
  return db.get(checkpointId).then(function (doc) {
    return doc.last_seq;
  }).catch(function (err) {
    if (err.status === 404) {
      return null;
    }
    throw err;
  });
}

function flushMicrotasks() {
  return new Promise(function (resolve) {
    setImmediate(function () {
      setImmediate(resolve);
    });
  });
}

function waitForAsyncWork() {
  return new Promise(function (resolve) {
    setTimeout(resolve, 40);
  });
}

function setupZombieScenario(opts) {
  var pair = makeDbPair(opts.label);
  var src = pair.src;
  var dst = pair.dst;

  var originalChanges = src.changes.bind(src);
  var originalPut = dst.put.bind(dst);

  var cp1Reached = createDeferred();
  var cp1Gate = createDeferred();
  var cp1Written = createDeferred();
  var changes1Arrived = createDeferred();
  var changes1Gate = createDeferred();
  var changes2Failed = createDeferred();
  var checkpointId = null;
  var injectFailure = true;
  var holdChanges1 = !opts.useBatchSize1;
  var changesSince2Calls = 0;
  var checkpointEvents = [];

  dst.put = function (doc) {
    if (injectFailure && doc && doc._id && doc._id.indexOf('_local/') === 0 &&
        doc.last_seq === 1) {
      checkpointId = doc._id;
      var args = arguments;
      cp1Reached.resolve();
      return cp1Gate.promise.then(function () {
        return originalPut.apply(dst, args);
      }).then(function (res) {
        cp1Written.resolve();
        return res;
      }, function (err) {
        cp1Written.reject(err);
        throw err;
      });
    }
    return originalPut.apply(dst, arguments);
  };

  src.changes = function (changesOpts) {
    if (!injectFailure) {
      return originalChanges(changesOpts);
    }

    if (holdChanges1 && changesOpts && changesOpts.since === 1) {
      holdChanges1 = false;
      changes1Arrived.resolve();
      var ee1 = makeChangesHandle(
        changes1Gate.promise.then(function () {
          return originalChanges(changesOpts);
        }).then(function (res) {
          res.results.forEach(function (row) {
            ee1.emit('change', row, res.pending, res.last_seq);
          });
          ee1.emit('complete', res);
          return res;
        })
      );
      return ee1;
    }

    if (changesOpts && changesOpts.since === 2) {
      changesSince2Calls++;
      if (changesSince2Calls === 1) {
        var err = new Error('transient 503');
        err.status = 503;
        return makeChangesHandle(
          cp1Reached.promise.then(function () {
            changes2Failed.resolve();
            throw err;
          })
        );
      }
    }

    return originalChanges(changesOpts);
  };

  return src.put({ _id: 'doc1', value: 1 }).then(function () {
    if (opts.useBatchSize1) {
      return src.put({ _id: 'doc2', value: 2 });
    }
  }).then(function () {
    return {
      src,
      dst,
      cp1Reached,
      cp1Gate,
      cp1Written,
      changes1Arrived,
      changes1Gate,
      changes2Failed,
      checkpointEvents,
      stopInjecting: function () {
        injectFailure = false;
      },
      getCheckpointId: function () {
        return checkpointId;
      },
      getChangesSince2Calls: function () {
        return changesSince2Calls;
      },
      destroy: function () {
        return Promise.all([src.destroy(), dst.destroy()]);
      }
    };
  });
}

describe('test.replication.js - abort & zombie continuation guards (#9307)', function () {
  this.timeout(5000);

  it('does not skip checkpoint on batch_size: 1 with retry: false', async function () {
    var ctx = await setupZombieScenario({ label: 'bs1_noretry', useBatchSize1: true });
    try {
      var repError = null;
      var repDone = new Promise(function (resolve) {
        ctx.dst.replicate.from(ctx.src, {
          batch_size: 1,
          live: false,
          retry: false
        }).on('checkpoint', function (info) {
          if (info && typeof info.checkpoint !== 'undefined') {
            ctx.checkpointEvents.push(info.checkpoint);
          }
        }).on('error', function (err) {
          repError = err;
          resolve();
        }).on('complete', resolve);
      });

      await Promise.all([ctx.cp1Reached.promise, ctx.changes2Failed.promise]);
      await repDone;
      ctx.cp1Gate.resolve();
      await ctx.cp1Written.promise;
      await waitForAsyncWork();

      should.exist(repError);
      ctx.getChangesSince2Calls().should.equal(1);
      ctx.checkpointEvents.should.deep.equal([]);

      var cpId = ctx.getCheckpointId();
      (await getCheckpointLastSeq(ctx.dst, cpId)).should.equal(1);
      (await getCheckpointLastSeq(ctx.src, cpId)).should.equal(1);

      ctx.stopInjecting();
      await ctx.dst.replicate.from(ctx.src, { live: false, retry: false });
      (await getAllDocIds(ctx.dst)).should.deep.equal(['doc1', 'doc2']);
    } finally {
      await ctx.destroy();
    }
  });

  it('does not skip checkpoint with default batch_size and concurrent write', async function () {
    var ctx = await setupZombieScenario({ label: 'default_bs', useBatchSize1: false });
    try {
      var repError = null;
      var repDone = new Promise(function (resolve) {
        ctx.dst.replicate.from(ctx.src, {
          live: false,
          retry: false
        }).on('error', function (err) {
          repError = err;
          resolve();
        }).on('complete', resolve);
      });

      await Promise.all([ctx.cp1Reached.promise, ctx.changes1Arrived.promise]);
      await ctx.src.put({ _id: 'doc2', value: 2 });
      ctx.changes1Gate.resolve();
      await ctx.changes2Failed.promise;
      await repDone;
      ctx.cp1Gate.resolve();
      await ctx.cp1Written.promise;
      await waitForAsyncWork();

      should.exist(repError);
      ctx.getChangesSince2Calls().should.equal(1);

      var cpId = ctx.getCheckpointId();
      (await getCheckpointLastSeq(ctx.dst, cpId)).should.equal(1);
      (await getCheckpointLastSeq(ctx.src, cpId)).should.equal(1);

      ctx.stopInjecting();
      await ctx.dst.replicate.from(ctx.src, { live: false, retry: false });
      (await getAllDocIds(ctx.dst)).should.deep.equal(['doc1', 'doc2']);
    } finally {
      await ctx.destroy();
    }
  });

  it('recovers all docs on retry: true without zombie changes() call', async function () {
    var ctx = await setupZombieScenario({ label: 'bs1_retry', useBatchSize1: true });
    try {
      var retryGate = createDeferred();
      var completed = new Promise(function (resolve, reject) {
        ctx.dst.replicate.from(ctx.src, {
          batch_size: 1,
          live: false,
          retry: true,
          back_off_function: function () {
            return 30;
          }
        }).on('requestError', function () {
          retryGate.resolve();
        }).on('complete', resolve)
          .on('error', reject);
      });

      await Promise.all([ctx.cp1Reached.promise, ctx.changes2Failed.promise, retryGate.promise]);
      // Release the aborted attempt's checkpoint before letting the retry observe clean src.
      ctx.cp1Gate.resolve();
      await flushMicrotasks();
      ctx.getChangesSince2Calls().should.equal(1);

      ctx.stopInjecting();
      await completed;
      (await getAllDocIds(ctx.dst)).should.deep.equal(['doc1', 'doc2']);
    } finally {
      await ctx.destroy();
    }
  });

  it('recovers all docs on live: true + retry: true', async function () {
    var ctx = await setupZombieScenario({ label: 'bs1_live_retry', useBatchSize1: true });
    try {
      var sawRetryActive = false;
      var rep;
      var done = new Promise(function (resolve, reject) {
        rep = ctx.dst.replicate.from(ctx.src, {
          batch_size: 1,
          live: true,
          retry: true,
          back_off_function: function () {
            return 30;
          }
        });
        rep.on('paused', function (err) {
          if (!err && sawRetryActive) {
            resolve();
          }
        }).on('error', reject);
      });

      await Promise.all([ctx.cp1Reached.promise, ctx.changes2Failed.promise]);
      ctx.cp1Gate.resolve();
      await flushMicrotasks();
      ctx.getChangesSince2Calls().should.equal(1);

      ctx.stopInjecting();
      sawRetryActive = true;
      await done;
      rep.cancel();
      await flushMicrotasks();

      (await getAllDocIds(ctx.dst)).should.deep.equal(['doc1', 'doc2']);
    } finally {
      await ctx.destroy();
    }
  });

  it('does not enter finishBatch or write checkpoint on empty-docs batch after abort',
    async function () {
      var pair = makeDbPair('empty_batch_abort');
      var src = pair.src;
      var dst = pair.dst;
      try {
        await src.put({ _id: 'doc1', value: 1 });
        var doc1 = await src.get('doc1');
        // Pre-populate doc1 on dst so target.revsDiff returns {} (currentBatch.docs = []).
        await dst.bulkDocs({ docs: [doc1], new_edits: false });

        var originalChanges = src.changes.bind(src);
        var originalRevsDiff = dst.revsDiff.bind(dst);
        var originalPut = dst.put.bind(dst);
        var revsDiffStarted = createDeferred();
        var revsDiffGate = createDeferred();
        var changesFailed = createDeferred();
        var cpWriteCount = 0;
        var changeEvents = 0;

        dst.put = function (doc) {
          if (doc && doc._id && doc._id.indexOf('_local/') === 0) {
            cpWriteCount++;
          }
          return originalPut.apply(dst, arguments);
        };

        dst.revsDiff = function (diff) {
          revsDiffStarted.resolve();
          return revsDiffGate.promise.then(function () {
            return originalRevsDiff(diff);
          });
        };

        src.changes = function (changesOpts) {
          if (changesOpts && changesOpts.since === 1) {
            var err = new Error('transient 503');
            err.status = 503;
            return makeChangesHandle(
              Promise.resolve().then(function () {
                changesFailed.resolve();
                throw err;
              })
            );
          }
          return originalChanges(changesOpts);
        };

        var repError = null;
        var repDone = new Promise(function (resolve) {
          dst.replicate.from(src, {
            batch_size: 1,
            live: false,
            retry: false
          }).on('change', function () {
            changeEvents++;
          }).on('error', function (err) {
            repError = err;
            resolve();
          }).on('complete', resolve);
        });

        await Promise.all([revsDiffStarted.promise, changesFailed.promise]);
        await repDone;
        revsDiffGate.resolve();
        await waitForAsyncWork();

        should.exist(repError);
        changeEvents.should.equal(0);
        cpWriteCount.should.equal(0);
      } finally {
        await Promise.all([src.destroy(), dst.destroy()]);
      }
    }
  );

  it('cancels active changes() feed on batch failure and skips queued nextTick paused event',
    async function () {
      var pair = makeDbPair('cancel_changes_nexttick');
      var src = pair.src;
      var dst = pair.dst;
      try {
        await src.bulkDocs([
          { _id: 'doc1', value: 1 },
          { _id: 'doc2', value: 2 }
        ]);

        var originalChanges = src.changes.bind(src);
        var originalBulkDocs = dst.bulkDocs.bind(dst);
        var changes2Cancelled = false;
        var pausedEvents = 0;

        src.changes = function (changesOpts) {
          if (changesOpts && changesOpts.since === 1) {
            var pendingPromise = new Promise(function () {});
            return makeChangesHandle(pendingPromise, function () {
              changes2Cancelled = true;
            });
          }
          return originalChanges(changesOpts);
        };

        dst.bulkDocs = function () {
          return Promise.reject(new Error('bulkDocs boom'));
        };

        var repError = null;
        var repDone = new Promise(function (resolve) {
          dst.replicate.from(src, {
            batch_size: 1,
            live: false,
            retry: false
          }).on('paused', function () {
            pausedEvents++;
          }).on('error', function (err) {
            repError = err;
            resolve();
          }).on('complete', resolve);
        });

        await repDone;
        await flushMicrotasks();

        should.exist(repError);
        changes2Cancelled.should.equal(true);
        pausedEvents.should.equal(0);

        dst.bulkDocs = originalBulkDocs;
      } finally {
        await Promise.all([src.destroy(), dst.destroy()]);
      }
    }
  );

  it('skips queued processPendingBatch paused event after changes() abort', async function () {
    var pair = makeDbPair('nexttick_paused');
    var src = pair.src;
    var dst = pair.dst;
    try {
      await src.put({ _id: 'doc1', value: 1 });
      var originalChanges = src.changes.bind(src);
      var pausedEvents = 0;

      src.changes = function (changesOpts) {
        if (changesOpts && !changesOpts.since) {
          var err = new Error('changes failed after row');
          var ee = makeChangesHandle(
            originalChanges(changesOpts).then(function (res) {
              res.results.forEach(function (row) {
                ee.emit('change', row, res.pending, res.last_seq);
              });
              throw err;
            })
          );
          return ee;
        }
        return originalChanges(changesOpts);
      };

      var repError = null;
      var repDone = new Promise(function (resolve) {
        dst.replicate.from(src, {
          batch_size: 100,
          live: false,
          retry: false
        }).on('paused', function () {
          pausedEvents++;
        }).on('error', function (err) {
          repError = err;
          resolve();
        }).on('complete', resolve);
      });

      await repDone;
      await waitForAsyncWork();

      should.exist(repError);
      pausedEvents.should.equal(0);
    } finally {
      await Promise.all([src.destroy(), dst.destroy()]);
    }
  });
});
