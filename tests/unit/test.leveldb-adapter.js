'use strict';

var path = require('path');
var chai = require('chai');
var should = chai.should();
var memdown = require('memdown');

var PouchDB = require('../../packages/node_modules/pouchdb-for-coverage');
var leveldbAdapter = require('../../packages/node_modules/pouchdb-adapter-leveldb');

PouchDB.plugin(leveldbAdapter);

function createSpyLeveldown(calls) {
  function SpyDown(location) {
    calls.open.push(location);
    return memdown(location);
  }
  SpyDown.destroy = function (location, cb) {
    calls.destroy.push(location);
    memdown.destroy(location, cb);
  };
  return SpyDown;
}

describe('test.leveldb-adapter.js', function () {
  var validNames = [
    'mydb',
    'a',
    'my_db',
    'my-db',
    'my$db',
    'my(db)+1',
    'dir/subdb',
    'a0'
  ];

  var invalidNames = [
    '../escape',
    './data/mydb',
    '/abs/path',
    'MyDB',
    '123db',
    '_reserved',
    'db with space',
    'db\\slash',
    'db.dot',
    ''
  ];

  validNames.forEach(function (name) {
    it('accepts valid database name: ' + JSON.stringify(name), function () {
      var calls = { open: [], destroy: [] };
      var db = new PouchDB(name, {
        adapter: 'leveldb',
        db: createSpyLeveldown(calls)
      });

      return db.info().then(function (info) {
        should.exist(info);
        calls.open.should.deep.equal([name]);
        return db.destroy();
      }).then(function () {
        calls.destroy.should.deep.equal([name]);
      });
    });
  });

  invalidNames.forEach(function (name) {
    it('rejects invalid database name: ' + JSON.stringify(name), function () {
      var calls = { open: [], destroy: [] };
      var db = new PouchDB(name, {
        adapter: 'leveldb',
        db: createSpyLeveldown(calls)
      });

      return db.info().then(function () {
        throw new Error('Expected invalid database name to be rejected: ' + JSON.stringify(name));
      }, function (err) {
        should.exist(err);
        err.should.be.an('error');
        err.message.should.include('Invalid database name');
        calls.open.should.have.lengthOf(0);
      });
    });
  });

  it('joins databaseDir and name with path.join for open and destroy', function () {
    var calls = { open: [], destroy: [] };
    var databaseDir = path.join('/tmp', 'pouchdb-test-dir');
    var name = 'valid_db-1';
    var expectedPath = path.join(databaseDir, name);
    var opts = {
      adapter: 'leveldb',
      db: createSpyLeveldown(calls),
      databaseDir: databaseDir
    };

    var db = new PouchDB(name, opts);
    return db.info().then(function () {
      calls.open.should.deep.equal([expectedPath]);
      should.not.exist(opts.name);
      opts.databaseDir.should.equal(databaseDir);
      return db.destroy();
    }).then(function () {
      calls.destroy.should.deep.equal([expectedPath]);
    });
  });

  it('allows relative databaseDir with a valid name', function () {
    var calls = { open: [], destroy: [] };
    var databaseDir = './data';
    var name = 'sub/mydb';
    var expectedPath = path.join(databaseDir, name);

    var db = new PouchDB(name, {
      adapter: 'leveldb',
      db: createSpyLeveldown(calls),
      databaseDir: databaseDir
    });

    return db.info().then(function () {
      calls.open.should.deep.equal([expectedPath]);
      return db.destroy();
    }).then(function () {
      calls.destroy.should.deep.equal([expectedPath]);
    });
  });
});
