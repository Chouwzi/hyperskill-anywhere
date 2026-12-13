import { describe, it, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  compressObject,
  computeBlobHash,
  createFileEntry,
  decodeBlob,
  decodeCommit,
  decodeSnapshot,
  decompressObject,
  encodeBlob,
  encodeCommit,
  encodeSnapshot,
  FileBasedStorageV3,
  META_TAG_LONG,
  META_TAG_STRING,
  OBJECT_TYPE_BLOB,
  OBJECT_TYPE_COMMIT,
  OBJECT_TYPE_SNAPSHOT,
  readModifiedUTF,
  readVarInt,
  readVarLong,
  writeModifiedUTF,
  writeVarInt,
  writeVarLong,
  type FileEntry,
} from '../src/storage';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function hexToBuf(hexWithSpaces: string): Buffer {
  return Buffer.from(hexWithSpaces.replace(/\s+/g, ''), 'hex');
}

describe('storage_v3 primitive codecs', () => {
  it('encodes and decodes 6-bit recursive varint/varlong matching verified test vectors', () => {
    const intVectors: Array<[number, number[]]> = [
      [0, [0]],
      [1, [1]],
      [191, [191]],
      [192, [192, 3]],
      [193, [193, 3]],
      [255, [255, 3]],
      [1000, [232, 15]],
      [16383, [255, 255, 3]],
      [104857600, [192, 192, 192, 208, 6]],
    ];

    for (const [val, expected] of intVectors) {
      const out: number[] = [];
      writeVarInt(out, val);
      assert.deepEqual(out, expected, `writeVarInt(${val}) mismatch`);
      const cursor = { offset: 0 };
      const decoded = readVarInt(Uint8Array.from(out), cursor);
      assert.equal(decoded, val, `readVarInt(${val}) mismatch`);
      assert.equal(cursor.offset, out.length);
    }

    // Verified epoch ms timestamp vector from SPEC_FORMAT_AND_STORAGE Section 1.2
    const tsOut: number[] = [];
    writeVarLong(tsOut, 1796716024351n);
    assert.deepEqual(tsOut, [223, 200, 237, 231, 212, 201, 26]);
    const tsCursor = { offset: 0 };
    assert.equal(readVarLong(Uint8Array.from(tsOut), tsCursor), 1796716024351n);

    // Current timestamp round-trip
    const now = BigInt(Date.now());
    const nowOut: number[] = [];
    writeVarLong(nowOut, now);
    assert.equal(readVarLong(Uint8Array.from(nowOut), { offset: 0 }), now);
  });

  it('encodes and decodes Java Modified UTF-8 including NUL, BMP, and 6-byte CESU-8 emoji', () => {
    // Embedded NUL -> 0xC0 0x80
    const nulOut: number[] = [];
    writeModifiedUTF(nulOut, '\u0000');
    assert.deepEqual(nulOut, [0x00, 0x02, 0xc0, 0x80]);
    assert.equal(readModifiedUTF(Uint8Array.from(nulOut), { offset: 0 }), '\u0000');

    // Emoji U+1F6A2 ("🚢") -> UTF-16 surrogate pair 0xD83D 0xDEA2 -> 6-byte CESU-8 ED A0 BD ED BA A2
    const shipOut: number[] = [];
    writeModifiedUTF(shipOut, '🚢');
    assert.deepEqual(shipOut, [0x00, 0x06, 0xed, 0xa0, 0xbd, 0xed, 0xba, 0xa2]);
    assert.equal(readModifiedUTF(Uint8Array.from(shipOut), { offset: 0 }), '🚢');

    // Mixed multilingual round-trip
    const mixed = 'Hello\u0000éЖ中€🚢Battleship';
    const mixedOut: number[] = [];
    writeModifiedUTF(mixedOut, mixed);
    assert.equal(readModifiedUTF(Uint8Array.from(mixedOut), { offset: 0 }), mixed);

    // Length > 65535 bytes must throw RangeError
    assert.throws(() => writeModifiedUTF([], 'a'.repeat(65536)), RangeError);
  });

  it('compresses with RFC 1950 zlib level 6 header (0x78 0x9C) and falls back to raw uncompressed', () => {
    const sample = Buffer.from('Hyperskill storage_v3 compression test payload', 'utf8');
    const compressed = compressObject(sample);
    assert.equal(compressed[0], 0x78);
    assert.equal(compressed[1], 0x9c);
    assert.deepEqual(decompressObject(compressed), sample);

    // Raw uncompressed fallback
    assert.deepEqual(decompressObject(sample), sample);
  });
});

describe('storage_v3 binary object vectors and edge cases', () => {
  it('reproduces all 4 verified binary test vectors from SPEC_FORMAT_AND_STORAGE byte-for-byte', () => {
    // Vector 1: Blob with empty metadata
    const v1 = encodeBlob({ content: 'public class Main {}\n', metadata: {} });
    assert.equal(v1.hash, '195519edc0c6ab625990061794153d9057728c04b11285ee6f41978969a8d9d4');
    const expectedV1 = hexToBuf(`
      01 0040 3139353531396564633063366162363235393930303631373934313533643930
      3537373238633034623131323835656536663431393738393639613864396434
      15 7075626c696320636c617373204d61696e207b7d0a 00
    `);
    assert.equal(v1.rawBytes.length, 90);
    assert.deepEqual(v1.rawBytes, expectedV1);
    assert.deepEqual(decodeBlob(v1.rawBytes).entry, { content: 'public class Main {}\n', metadata: {} });

    // Vector 2: Blob with non-default metadata (Test file)
    const v2Entry: FileEntry = {
      content: 'class Tests {}\n',
      metadata: { visible: false, editable: false, propagatable: false },
    };
    const v2 = encodeBlob(v2Entry);
    assert.equal(v2.hash, 'f3f44870e4302f22f2cc17d11e74ed178962d6d300a83a64d9d1d7a66e9b4ad3');
    const expectedV2 = hexToBuf(`
      01 0040 6633663434383730653433303266323266326363313764313165373465643137
      3839363264366433303061383361363464396431643761363665396234616433
      0f 636c617373205465737473207b7d0a
      03
        0007 76697369626c65 00
        0008 6564697461626c65 00
        000c 70726f706167617461626c65 00
    `);
    assert.equal(v2.rawBytes.length, 120);
    assert.deepEqual(v2.rawBytes, expectedV2);
    assert.deepEqual(decodeBlob(v2.rawBytes).entry, v2Entry);

    // Vector 3: Snapshot referencing Vectors 1 & 2
    const snapMap = new Map<string, string>([
      ['src/Main.java', v1.hash],
      ['test/Tests.java', v2.hash],
    ]);
    const v3 = encodeSnapshot(snapMap);
    assert.equal(v3.hash, 'da94d44473ee3a1d34efc0045cb15c7518feb915c5dd6b053f2d89e483812752');
    const expectedV3 = hexToBuf(`
      02 02
        000d 7372632f4d61696e2e6a617661
        0040 3139353531396564633063366162363235393930303631373934313533643930
             3537373238633034623131323835656536663431393738393639613864396434
        000f 746573742f54657374732e6a617661
        0040 6633663434383730653433303266323266326363313764313165373465643137
             3839363264366433303061383361363464396431643761363665396234616433
    `);
    assert.equal(v3.rawBytes.length, 166);
    assert.deepEqual(v3.rawBytes, expectedV3);
    assert.deepEqual(Array.from(decodeSnapshot(v3.rawBytes).entries()), Array.from(snapMap.entries()));

    // Vector 4: Root Commit referencing Vector 3
    const v4 = encodeCommit({
      snapshotHash: v3.hash,
      parentHashes: [],
      timestampMs: 1796716024351n,
      message: 'Initial stage',
    });
    assert.equal(v4.hash, '248658c026c740b95d7c7250a8454eec413526258e9aa321567f16d5116654bf');
    const expectedV4 = hexToBuf(`
      03
        0040 6461393464343434373365653361316433346566633030343563623135633735
             3138666562393135633564643662303533663264383965343833383132373532
        00
        dfc8ede7d4c91a
        000d 496e697469616c207374616765
    `);
    assert.equal(v4.rawBytes.length, 90);
    assert.deepEqual(v4.rawBytes, expectedV4);
    const decodedCommit = decodeCommit(v4.rawBytes, v4.hash);
    assert.equal(decodedCommit.snapshotHash, v3.hash);
    assert.deepEqual(decodedCommit.parentHashes, []);
    assert.equal(decodedCommit.timestampMs, 1796716024351);
    assert.equal(decodedCommit.message, 'Initial stage');
  });

  it('enforces metadata tag 3 Long-only guard and EOF-safe empty commit message', () => {
    // Integer gets tag 3 (META_TAG_LONG), non-integer float gets tag 2 (META_TAG_STRING)
    const encoded = encodeBlob({
      content: 'hi',
      metadata: { intVal: 42, floatVal: 1.5 },
    });
    const decoded = decodeBlob(encoded.rawBytes);
    assert.equal(decoded.entry.metadata.intVal, 42);
    assert.equal(decoded.entry.metadata.floatVal, '1.5');

    // Verify raw wire tags directly
    const intKeyIdx = encoded.rawBytes.indexOf(Buffer.from('intVal'));
    assert.equal(encoded.rawBytes[intKeyIdx + 6], META_TAG_LONG);
    const floatKeyIdx = encoded.rawBytes.indexOf(Buffer.from('floatVal'));
    assert.equal(encoded.rawBytes[floatKeyIdx + 8], META_TAG_STRING);

    // Commit without trailing message field decodes safely to ""
    const out: number[] = [OBJECT_TYPE_COMMIT];
    writeModifiedUTF(out, 'a'.repeat(64));
    writeVarInt(out, 0);
    writeVarLong(out, 1700000000000n);
    const commit = decodeCommit(Buffer.from(out));
    assert.equal(commit.message, '');
    assert.equal(commit.timestampMs, 1700000000000);
  });

  it('handles hash collision suffixes (_1, _2) and snapshot deduplication vs merge commits', async () => {
    const dir = await makeTempDir('hs-storage-collision-');
    const storage = new FileBasedStorageV3(dir);
    await storage.init();
    assert.equal(await storage.getVersion(), 3);

    // Force a mock collision by writing two different raw objects under the same baseHash
    const fakeHash = 'ab'.repeat(32);
    const first = await storage.writeObject(fakeHash, Buffer.from('object-one'));
    assert.equal(first, fakeHash);
    // Identical bytes deduplicate to same hash
    const dup = await storage.writeObject(fakeHash, Buffer.from('object-one'));
    assert.equal(dup, fakeHash);
    // Different bytes under same baseHash get `_1` and `_2`
    const col1 = await storage.writeObject(fakeHash, Buffer.from('object-two'));
    assert.equal(col1, `${fakeHash}_1`);
    const col2 = await storage.writeObject(fakeHash, Buffer.from('object-three'));
    assert.equal(col2, `${fakeHash}_2`);
    assert.equal((await storage.readRawObject(col1)).toString('utf8'), 'object-two');
    assert.equal((await storage.readRawObject(col2)).toString('utf8'), 'object-three');

    // Deduplication on saveSnapshot vs always-write on saveMergeSnapshot
    const entries = new Map<string, FileEntry>([
      ['src/Main.java', createFileEntry('class Main {}')],
    ]);
    const saved1 = await storage.saveSnapshot('stage_1', entries, null, 'Initial');
    assert.equal(saved1, true);
    const saved2 = await storage.saveSnapshot('stage_1', entries, null, 'Duplicate');
    assert.equal(saved2, false);

    await storage.saveSnapshot(
      'stage_2',
      new Map([['src/Main.java', createFileEntry('class Main { int x; }')]]),
      'stage_1',
      'Stage 2',
    );
    const tip1Before = await storage.resolveRef('stage_1');
    const tip2Before = await storage.resolveRef('stage_2');
    const mergeHash = await storage.saveMergeSnapshot(
      'stage_2',
      new Map([['src/Main.java', createFileEntry('class Main { int x; }')]]),
      ['stage_2', 'stage_1'],
      'Merge commit',
    );
    const mergeCommit = await storage.getCommit(mergeHash);
    assert.deepEqual(mergeCommit.parentHashes, [tip2Before, tip1Before]);
    assert.equal(await storage.isRefAncestor('stage_1', 'stage_2'), true);
  });
});

describe('live read-only IntelliJ storage_v3 round-trip verification', () => {
  const fixtureRoot = process.env.HYPERSKILL_FIXTURE_PROJECT;
  const LIVE_STORAGE_SRC = fixtureRoot
    ? path.join(fixtureRoot, '.idea', 'frameworkLessonHistory', 'storage_v3')
    : '';

  it('parses and byte-for-byte re-encodes 100% of objects from a sandboxed copy of an IntelliJ storage_v3 fixture', async (t) => {
    if (!LIVE_STORAGE_SRC || !fsSync.existsSync(LIVE_STORAGE_SRC)) {
      t.skip('Set HYPERSKILL_FIXTURE_PROJECT to run optional live IntelliJ storage_v3 round-trip test');
      return;
    }

    const sandboxDir = await makeTempDir('hs-live-roundtrip-');
    const sandboxStorageDir = path.join(sandboxDir, 'storage_v3');
    await fs.cp(LIVE_STORAGE_SRC, sandboxStorageDir, { recursive: true });

    const storage = new FileBasedStorageV3(sandboxStorageDir);
    assert.equal(await storage.getVersion(), 3);
    const head = await storage.getHead();
    assert.ok(head && head.startsWith('stage_'), `Expected HEAD ref, got ${head}`);

    const refs = await storage.getAllRefs();
    assert.ok(refs.length >= 1, 'Expected at least 1 stage ref');

    const allHashes = await storage.listAllObjectHashes();
    assert.ok(allHashes.length > 0, 'Expected live objects in storage_v3');

    let blobs = 0;
    let snapshots = 0;
    let commits = 0;
    let hashMismatches = 0;
    let byteMismatches = 0;

    for (const objHash of allHashes) {
      const raw = await storage.readRawObject(objHash);
      const baseHash = objHash.includes('_') ? objHash.split('_')[0] : objHash;
      const type = raw[0];

      if (type === OBJECT_TYPE_BLOB) {
        blobs++;
        const { storedHash, entry } = decodeBlob(raw);
        const reencoded = encodeBlob(entry);
        assert.equal(storedHash, computeBlobHash(entry.content, entry.metadata));
        if (reencoded.hash !== baseHash) hashMismatches++;
        if (!reencoded.rawBytes.equals(raw)) byteMismatches++;
      } else if (type === OBJECT_TYPE_SNAPSHOT) {
        snapshots++;
        const map = decodeSnapshot(raw);
        const reencoded = encodeSnapshot(map);
        if (reencoded.hash !== baseHash) hashMismatches++;
        if (!reencoded.rawBytes.equals(raw)) byteMismatches++;
      } else if (type === OBJECT_TYPE_COMMIT) {
        commits++;
        const commit = decodeCommit(raw, objHash);
        const reencoded = encodeCommit({
          snapshotHash: commit.snapshotHash,
          parentHashes: commit.parentHashes,
          timestampMs: commit.timestampMs,
          message: commit.message,
        });
        if (reencoded.hash !== baseHash) hashMismatches++;
        if (!reencoded.rawBytes.equals(raw)) byteMismatches++;
      } else {
        assert.fail(`Unexpected object type ${type} for ${objHash}`);
      }
    }

    assert.equal(hashMismatches, 0, `Expected 0 hash mismatches across ${allHashes.length} objects`);
    assert.equal(byteMismatches, 0, `Expected 0 byte mismatches across ${allHashes.length} objects`);
    assert.ok(blobs > 0 && snapshots > 0 && commits > 0);
  });
});
