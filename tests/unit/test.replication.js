'use strict';

var chai = require('chai');
var EventEmitter = require('events').EventEmitter;
var memdown = require('memdown');
var PouchDB = require('../../packages/node_modules/pouchdb-for-coverage');

var should = chai.should();

function createDeferred() {
  var resolve;
  var reject;
  var promise = new Promise(function (res, rej) {
    resolve = res;
    reject = rej;
  });
  return { promise: promise, resolve: resolve, reject: reject };
}

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

function createFakeChangesPromise(promise) {
  var ee = new EventEmitter();
  ee.then = promise.then.bind(promise);
  ee.catch = promise.catch.bind(promise);
  ee.cancel = function () {};
  return ee;
}

function getAllDocIds(db) {
  return db.allDocs().then(function (res) {
    return res.rows.map(function (row) {
      return row.id;
    }).sort();
  });
}

function findCheckpointLastSeq(db, checkpointId) {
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

function setupZombieScenario(opts) {
  var dbPrefix = 'zombie_' + opts.label + '_' + Date.now() + '_';
  var src = new PouchDB({ name: dbPrefix + 'src', db: memdown });
  var dst = new PouchDB({ name: dbPrefix + 'dst', db: memdown });

  var originalChanges = src.changes.bind(src);
  var originalPut = dst.put.bind(dst);

  var changesCallCount = 0;
  var zombieChangesCalled = false;
  var checkpointId = null;
  var cp1Gate = createDeferred();
  var cp1Reached = createDeferred();
  var changes3Failed = createDeferred();
  var injectFailure = true;

  dst.put = function (doc) {
    if (injectFailure && doc && doc._id && doc._id.indexOf('_local/') === 0 &&
        doc.last_seq === 1) {
      checkpointId = doc._id;
      var args = arguments;
      cp1Reached.resolve();
      return cp1Gate.promise.then(function () {
        return originalPut.apply(dst, args);
      });
    }
    return originalPut.apply(dst, arguments);
  };

  src.changes = function (changesOpts) {
    if (!injectFailure) {
      return originalChanges(changesOpts);
    }

    changesCallCount++;
    var callNum = changesCallCount;

    if (callNum === 1) {
      return originalChanges(Object.assign({}, changesOpts, { limit: 1 }));
    }

    if (callNum === 2) {
      return createFakeChangesPromise(
        cp1Reached.promise.then(function () {
          return originalChanges(Object.assign({}, changesOpts, { limit: 1 }));
        })
      );
    }

    if (callNum === 3) {
      var err = new Error('transient 503');
      err.status = 503;
      var failPromise = Promise.resolve().then(function () {
        changes3Failed.resolve();
        throw err;
      });
      return createFakeChangesPromise(failPromise);
    }

    if (callNum === 4) {
      zombieChangesCalled = true;
    }

    return originalChanges(changesOpts);
  };

  // Properly emit 'change' events for call 2
  var wrappedChanges = src.changes;
  src.changes = function (changesOpts) {
    if (!injectFailure) {
      return originalChanges(changesOpts);
    }

    var nextCall = changesCallCount + 1;
    if (nextCall === 2) {
      changesCallCount++;
      var ee = new EventEmitter();
      var p = cp1Reached.promise.then(function () {
        return originalChanges(Object.assign({}, changesOpts, { limit: 1 }));
      }).then(function (res) {
        res.results.forEach(function (row) {
          ee.emit('change', row, res.pending, res.last_seq);
        });
        ee.emit('complete', res);
        return res;
      });
      ee.then = p.then.bind(p);
      ee.catch = p.catch.bind(p);
      ee.cancel = function () {};
      return ee;
    }

    return wrappedChanges(changesOpts);
  };

  return src.bulkDocs([
    { _id: 'doc1', value: 1 },
    { _id: 'doc2', value: 2 }
  ]).then(function () {
    return {
      src: src,
      dst: dst,
      cp1Gate: cp1Gate,
      changes3Failed: changes3Failed,
      stopInjecting: function () {
        injectFailure = false;
      },
      getCheckpointId: function () {
        return checkpointId;
      },
      getStats: function () {
        return {
          changesCallCount: changesCallCount,
          zombieChangesCalled: zombieChangesCalled
        };
      },
      destroy: function () {
        return Promise.all([src.destroy(), dst.destroy()]);
      }
    };
  });
}

describe('test.replication.js - zombie batch checkpoint skip (#9307)', function () {
  this.timeout(5000);

  it('does not skip checkpoint past discarded batch when retry is false', async function () {
    var ctx = await setupZombieScenario({ label: 'noretry' });
    try {
      var repError = null;
      var repDone = new Promise(function (resolve) {
        ctx.dst.replicate.from(ctx.src, {
          batch_size: 1,
          live: false,
          retry: false
        }).on('error', function (err) {
          repError = err;
          resolve();
        }).on('complete', function () {
          resolve();
        });
      });

      await ctx.changes3Failed.promise;
      await sleep(20);
      ctx.cp1Gate.resolve();
      await repDone;
      await sleep(50);

      should.exist(repError);
      ctx.getStats().zombieChangesCalled.should.equal(false);

      var cpId = ctx.getCheckpointId();
      var dstCp = await findCheckpointLastSeq(ctx.dst, cpId);
      var srcCp = await findCheckpointLastSeq(ctx.src, cpId);
      should.equal(dstCp, 1);
      should.equal(srcCp, 1);

      ctx.stopInjecting();
      await ctx.dst.replicate.from(ctx.src, { live: false, retry: false });

      var dstDocs = await getAllDocIds(ctx.dst);
      dstDocs.should.deep.equal(['doc1', 'doc2']);
    } finally {
      await ctx.destroy();
    }
  });

  it('recovers all docs on retry: true after pipelined changes() failure', async function () {
    var ctx = await setupZombieScenario({ label: 'retry' });
    try {
      var completed = new Promise(function (resolve, reject) {
        ctx.dst.replicate.from(ctx.src, {
          batch_size: 1,
          live: false,
          retry: true,
          back_off_function: function () {
            return 50;
          }
        }).on('complete', resolve)
          .on('error', reject);
      });

      await ctx.changes3Failed.promise;
      await sleep(20);
      ctx.cp1Gate.resolve();
      // Wait past any zombie window before disabling fault injection for retry
      await sleep(20);
      ctx.stopInjecting();

      await completed;

      var dstDocs = await getAllDocIds(ctx.dst);
      dstDocs.should.deep.equal(['doc1', 'doc2']);
    } finally {
      await ctx.destroy();
    }
  });

  it('recovers all docs on live: true + retry: true after pipelined changes() failure',
    async function () {
      var ctx = await setupZombieScenario({ label: 'live_retry' });
      try {
        var rep;
        var pausedAfterRetry = new Promise(function (resolve, reject) {
          var sawPausedAfterFix = false;
          rep = ctx.dst.replicate.from(ctx.src, {
            batch_size: 1,
            live: true,
            retry: true,
            back_off_function: function () {
              return 50;
            }
          });
          rep.on('paused', function () {
            if (!sawPausedAfterFix) {
              return;
            }
            resolve();
          }).on('error', reject);

          ctx.changes3Failed.promise.then(function () {
            return sleep(20);
          }).then(function () {
            ctx.cp1Gate.resolve();
            return sleep(20);
          }).then(function () {
            ctx.stopInjecting();
            sawPausedAfterFix = true;
          });
        });

        await pausedAfterRetry;
        rep.cancel();
        await sleep(30);

        var dstDocs = await getAllDocIds(ctx.dst);
        dstDocs.should.deep.equal(['doc1', 'doc2']);
      } finally {
        await ctx.destroy();
      }
    }
  );
});
