var fs             = require('fs')
  , clarinet       = require('../clarinet.js')
  , chunks         = clarinet.createStream()
  , assert         = require('assert')
  ;

var han_value = '我spl我it我';
var han_obj = '{"thing":"' + han_value + '"}';
var han_test_obj = '';
var han_buffer_first = new Buffer([0xe6, 0x88]);
var han_buffer_second = new Buffer([0x91, 0x73, 0x70, 0x6c, 0xe6, 0x88, 0x91, 0x69, 0x74, 0xe6, 0x88]);
var han_buffer_third = new Buffer([0x91]);
var han_buffer_full = new Buffer([
  0xe6, 0x88, 0x91,
  0x73, 0x70, 0x6c,
  0xe6, 0x88, 0x91,
  0x69, 0x74,
  0xe6, 0x88, 0x91
]);

describe('clarinet', function(){
  describe('#utf8-chunks', function() {
    it('should be able to parse utf8 characters split across data chunks', function (done){
      chunks.on("error", function (err) { done(err); });

      chunks.on("data", function (data) {
        han_test_obj += data;
      });

      chunks.on("end", function () {
        assert.equal(han_obj, han_test_obj);
        done();
      });

      chunks.write('{"thing":"');
      chunks.write(han_buffer_first);
      chunks.write(han_buffer_second);
      chunks.write(han_buffer_third);
      //chunks.write(han_buffer_full);
      chunks.write('"}');
      chunks.end();
    });

    it('should deliver a four byte character split byte by byte exactly once', function (done){
      var stream = clarinet.createStream()
        , text   = ''
        , values = []
        ;
      stream.on('error', done);
      stream.on('data', function (data) { text += data; });
      stream.on('value', function (value) { values.push(value); });
      stream.on('end', function () {
        // U+1F600 GRINNING FACE
        assert.equal('["😀"]', text);
        assert.deepEqual(["😀"], values);
        done();
      });
      stream.write(Buffer.from('["'));
      stream.write(Buffer.from([0xf0]));
      stream.write(Buffer.from([0x9f]));
      stream.write(Buffer.from([0x98]));
      stream.write(Buffer.from([0x80]));
      stream.write(Buffer.from('"]'));
      stream.end();
    });

    it('should not retain more than one partial character between writes', function (done){
      var stream = clarinet.createStream()
        , text   = ''
        ;
      stream.on('error', done);
      stream.on('data', function (data) { text += data; });
      stream.on('end', function () {
        assert.equal(han_obj, text);
        done();
      });
      stream.write('{"thing":"');
      stream.write(Buffer.from([0xe6, 0x88]));
      assert.ok(stream.bytes_remaining <= 2);
      stream.write(Buffer.from([0x91]));
      assert.equal(0, stream.bytes_remaining);
      stream.write(Buffer.from([0x73, 0x70, 0x6c]));
      stream.write(Buffer.from([0xe6, 0x88, 0x91]));
      stream.write(Buffer.from([0x69, 0x74, 0xe6, 0x88]));
      assert.ok(stream.bytes_remaining <= 2,
                'only a single partial character should be buffered');
      stream.write(Buffer.from([0x91]));
      stream.write('"}');
      stream.end();
    });
  });

  describe('#utf8-invalid', function() {
    function expectEncodingError (label, chunksToWrite, endChunks) {
      it(label, function (done){
        var stream  = clarinet.createStream()
          , values  = []
          , output  = ''
          , errored = false
          , ended   = false
          ;
        stream.on('error', function (err) { errored = true; });
        stream.on('value', function (value) { values.push(value); });
        stream.on('data', function (data) { output += data; });
        stream.on('end', function () { ended = true; });

        chunksToWrite.forEach(function (chunk) { stream.write(chunk); });

        var writeReturn = stream.write(Buffer.from('"}'));
        var endReturn   = stream.end();

        assert.ok(errored, 'expected an encoding error');
        assert.deepEqual([], values, 'must not deliver a replacement value');
        assert.equal(false, ended, 'must not signal a successful end');
        assert.equal(false, writeReturn);
        assert.equal(false, endReturn);

        // the stream must not hang on further writes/ends
        assert.doesNotThrow(function () { stream.write(Buffer.from('x')); });
        assert.doesNotThrow(function () { stream.end(); });
        done();
      });
    }

    var prefix = Buffer.from('{"a":"');

    expectEncodingError('rejects isolated continuation byte 0x80',
      [prefix, Buffer.from([0x80])]);
    expectEncodingError('rejects lead byte 0xFF',
      [prefix, Buffer.from([0xff])]);
    expectEncodingError('rejects invalid continuation in one chunk',
      [prefix, Buffer.from([0xe6, 0x28, 0x91])]);
    expectEncodingError('rejects invalid continuation spanning chunks',
      [prefix, Buffer.from([0xe6]), Buffer.from([0x28])]);
    expectEncodingError('rejects overlong encoding C0 AF',
      [prefix, Buffer.from([0xc0, 0xaf])]);
    expectEncodingError('rejects UTF-16 surrogate ED A0 80',
      [prefix, Buffer.from([0xed, 0xa0, 0x80])]);
    expectEncodingError('rejects code point above U+10FFFF',
      [prefix, Buffer.from([0xf4, 0x90, 0x80, 0x80])]);

    it('reports an incomplete sequence when the stream ends', function (done){
      var stream  = clarinet.createStream()
        , values  = []
        , errored = false
        , ended   = false
        ;
      stream.on('error', function (err) { errored = true; });
      stream.on('value', function (value) { values.push(value); });
      stream.on('end', function () { ended = true; });

      stream.write(Buffer.from('{"a":"'));
      stream.write(Buffer.from([0xe6, 0x88]));
      var endReturn = stream.end();

      assert.ok(errored, 'expected an encoding error');
      assert.deepEqual([], values);
      assert.equal(false, ended);
      assert.equal(false, endReturn);

      // resetting and reusing the stream should still work
      stream.resume();
      var text = '';
      stream.on('data', function (data) { text += data; });
      stream.write('"ok"}');
      stream.end();
      assert.match ? assert.match(text, /"ok"/) : assert.ok(/"ok"/.test(text));
      done();
    });
  });
});
