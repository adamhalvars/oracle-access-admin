// Preload with `node -r ./test/fake-register.js server.js` to run the app against the
// in-memory fake Oracle in test/fake-oracledb.js instead of a real database.
const Module = require('module');
const path = require('path');
const fake = path.join(__dirname, 'fake-oracledb.js');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'oracledb') return fake;
  return resolve.call(this, request, ...rest);
};
console.log('*** Using the FAKE in-memory Oracle (test/fake-oracledb.js), not a real database ***');
