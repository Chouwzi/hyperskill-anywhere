# Hyperskill Anywhere — Course Format, `storage_v3` Engine, Stage Propagation & History UI Specification

> **Status**: Implementation-Ready Reverse-Engineering Specification
> **Baseline Target**: JetBrains `HyperskillAcademy` Plugin `2026.23-2026.2` (IntelliJ IDEA `2026.2`)
> **Inspected Artifacts (Read-Only)**:
> - `hs-framework-storage.jar` (`FileBasedFrameworkStorage`, `FileEntry`, `FrameworkStorageUtils`, `Commit`, `RefInfo`)
> - `hs-edu-format.jar` (`YamlMapper`, YAML v5 mixins/builders, `Course`/`FrameworkLesson`/`Task`/`TaskFile`/`EduFile`, `HyperskillCourse`/`HyperskillStage`)
> - `hs-core.jar` (`FrameworkLessonManagerImpl`, `FrameworkStorage`, `FrameworkLessonUtilsKt`, `UserChangesKt`, `LessonExtKt`, `TaskFileExt`, `HistoryTab`, `HistoryLinkHandler`, `PropagationConflictDialog`, `ApplyCodeAction`, `FrameworkTaskUpdateInfo`, `GeneratorUtils`, `SQLiteLearningObjectsStorage`, `HyperskillConnector`, `StepikTaskBuilder`, `HyperskillTaskBuilder`)
> - `hs-jvm-core.jar` & `hs-Java.jar` (`GradleCourseProjectGenerator`, `hyperskill-settings.gradle.ft`, `hyperskill-java-build.gradle.ft`)
> - **Empirical Validation**: Read-only parser & re-encoder tested against all **2,144 live objects** (694 blobs, 707 snapshots, 743 commits) in a real IntelliJ `storage_v3` repository — **0 hash mismatches, 0 byte-for-byte re-encoding mismatches**.

---

## Compatibility Contract

**Hyperskill Anywhere** MUST maintain **full bidirectional on-disk compatibility** with JetBrains IntelliJ IDEA's Hyperskill Academy plugin:

1. **Read Compatibility**: Any project created or edited in IntelliJ IDEA (YAML v5 metadata, `.idea/.author_contents_storage_db`, `.idea/frameworkLessonHistory/storage_v3`) opens cleanly in Hyperskill Anywhere with full stage history intact.
2. **Write Compatibility**: Any stage switch, auto-save, conflict merge, file restore, or task check performed by Hyperskill Anywhere writes valid YAML v5 files and valid `storage_v3` objects/refs/`HEAD` that IntelliJ IDEA reads without error or corruption.
3. **Behavioral Safety Divergence (Intentional Bug Fixes)**: While the **on-disk format** is 100% identical, Hyperskill Anywhere intentionally fixes **three severe bugs** in `HyperskillAcademy 2026.23-2026.2` (Section 4):
   - **Bug A**: Eliminates silent deletion of learner-created files (`withoutDeletedTemplateFiles`).
   - **Bug B**: Fixes blind history diff and broken restore (`HistoryLinkHandler.showDiff` & `ApplyCodeAction`).
   - **Bug C**: Eliminates the hardcoded 20-commit history cutoff (`HistoryTab.collectCommitsForRef`).

---

## 1. `storage_v3` Binary Format Specification

Implemented in `org.hyperskill.academy.learning.framework.storage.FileBasedFrameworkStorage`, `FileEntry`, and `FrameworkStorageUtils` (`hs-framework-storage.jar`).

### 1.1 Storage Location & Directory Layout

For a project located at `<projectRoot>`:

```text
<projectRoot>/
└── .idea/
    └── frameworkLessonHistory/
        └── storage_v3/                  # Derived via storagePath.resolveSibling("storage_v3")
            ├── version                  # UTF-8 text: "3\n"
            ├── HEAD                     # UTF-8 text: active ref name (e.g. "stage_2286\n"), optional
            ├── refs/
            │   ├── stage_2281           # UTF-8 text: 64-char lowercase hex commit hash (+ newline)
            │   ├── stage_2282
            │   └── ...
            └── objects/
                ├── 00/
                │   └── 00a1b2...        # Zlib-compressed binary object (Blob, Snapshot, or Commit)
                ├── 01/
                │   └── ...
                └── ff/
                    └── ...
```

#### File-by-File Rules

| Path | Encoding | Content & Semantics |
| :--- | :--- | :--- |
| `version` | UTF-8 text | Single line `"3"` (written via `Files.write(versionFile, listOf("3"))`; reader parses `lines.firstOrNull()?.toInt()`). |
| `HEAD` | UTF-8 text | Single line containing the current ref name (e.g., `stage_2286`), trimmed on read. Deleted if `setHead(null)` is called. Written atomically via `head*.tmp` in `storage_v3/` → `ATOMIC_MOVE` + `REPLACE_EXISTING` (fallback to non-atomic `REPLACE_EXISTING` on filesystems rejecting atomic move). |
| `refs/<refName>` | UTF-8 text | Single line containing the 64-character lowercase SHA-256 hex commit hash (or collision-suffixed hash), trimmed on read. Written atomically via `ref*.tmp` in `refs/` → atomic rename. `getAllRefNames()` ignores any filename ending with `.tmp` and sorts lexicographically. |
| `objects/<prefix>/<hash>` | Zlib binary | `<prefix>` is `hash.slice(0, 2)` (or `"xx"` if `hash.length < 2`). Written atomically via `obj*.tmp` in `storage_v3/` → atomic rename. |

#### Ref Naming Convention (`FrameworkLessonUtilsKt.getStorageRef`)

```ts
export function getStorageRef(course: Course, task: Task): string {
  if (course.type === 'hyperskill' && course.stages && task.index >= 1 && task.index <= course.stages.length) {
    const stage = course.stages[task.index - 1];
    if (stage && stage.id > 0) {
      return `stage_${stage.id}`;
    }
  }
  return `step_${task.id}`;
}
```

> **Note**: Stage refs use `stage_<HyperskillStage.id>` (e.g., `stage_2286`), NOT `stage_<stepId>`. Non-Hyperskill courses or standalone topic problems fall back to `step_<task.id>`.

#### Hash Collision Resolution

When saving an object with base hash `baseHash`:
1. Check `objects/<baseHash[0..2]>/<baseHash>`.
2. If the file exists:
   - Read and decompress its raw bytes.
   - If decompressed bytes are **byte-for-byte identical** to the new `rawBytes`, deduplicate (skip write and return `baseHash`).
   - Otherwise (collision), probe `candidate = `${baseHash}_${counter}`` for `counter = 1, 2, ...` until either an identical existing object is found or an unused path is found, then write to `objects/<candidate[0..2]>/<candidate>` and return `candidate`.

---

### 1.2 Primitive Wire Encodings

#### A. 6-Bit Recursive Varint (`FrameworkStorageUtils.writeINT` / `readINT` / `writeLONG` / `readLONG`)

> **CRITICAL WARNING**: `storage_v3` does **NOT** use standard LEB128 (7-bit) and does **NOT** use JetBrains `DataInputOutputUtilRt.writeLONG` (which uses 6 bits on byte 0 and 7 bits on bytes 1+).
> `FrameworkStorageUtils` uses a **6-bit recursive encoding on EVERY continuation byte** (threshold `192 = 0xC0`, mask `63 = 0x3F`, shift `6`). Using `DataInputOutputUtilRt` or LEB128 will corrupt every multi-byte length and every commit timestamp!

Exact algorithm (decompiled from `FrameworkStorageUtils.class` and verified against all 743 live commit timestamps):

- If `0 <= value < 192`: emit single byte `value`.
- Otherwise: emit byte `192 + (value & 63)`, then recursively encode `value >>> 6` (unsigned right shift by 6 bits: 32-bit unsigned for `INT`, 64-bit unsigned for `LONG`).

```ts
/**
 * Encodes an unsigned 32-bit integer (FrameworkStorageUtils.writeINT).
 * For non-negative values; negative values shift as uint32 via `>>> 6`.
 */
export function writeVarInt(out: number[], value: number): void {
  let v = value | 0;
  while (v < 0 || v >= 192) {
    out.push(192 + (v & 63));
    v = v >>> 6;
  }
  out.push(v);
}

/**
 * Decodes a 32-bit integer (FrameworkStorageUtils.readINT).
 */
export function readVarInt(buf: Uint8Array, state: { offset: number }): number {
  const b = buf[state.offset++];
  if (b === undefined) throw new Error('Unexpected EOF reading varInt');
  return b < 192 ? b : (b - 192) + (readVarInt(buf, state) << 6);
}

/**
 * Encodes a 64-bit integer such as epoch millisecond timestamps (FrameworkStorageUtils.writeLONG).
 */
export function writeVarLong(out: number[], value: bigint): void {
  let v = BigInt.asIntN(64, value);
  while (v < 0n || v >= 192n) {
    out.push(192 + Number(v & 63n));
    v = BigInt.asUintN(64, v) >> 6n;
  }
  out.push(Number(v));
}

/**
 * Decodes a 64-bit integer (FrameworkStorageUtils.readLONG).
 */
export function readVarLong(buf: Uint8Array, state: { offset: number }): bigint {
  const b = buf[state.offset++];
  if (b === undefined) throw new Error('Unexpected EOF reading varLong');
  return b < 192 ? BigInt(b) : BigInt(b - 192) + (readVarLong(buf, state) << 6n);
}
```

**Verified Varint Test Vectors:**

| Value | Hex Bytes | Decimal Bytes |
| :--- | :--- | :--- |
| `0` | `00` | `[0]` |
| `191` | `bf` | `[191]` |
| `192` | `c0 03` | `[192, 3]` |
| `193` | `c1 03` | `[193, 3]` |
| `255` | `ff 03` | `[255, 3]` |
| `1000` | `e8 0f` | `[232, 15]` |
| `1796716024351` (epoch ms) | `df c8 ed e7 d4 c9 1a` | `[223, 200, 237, 231, 212, 201, 26]` |

#### B. Java Modified UTF-8 (`DataOutput.writeUTF` / `DataInput.readUTF`)

All strings in `storage_v3` **except** blob file content are encoded with Java's `DataOutput.writeUTF`:
1. 2-byte big-endian unsigned integer (`uint16`) specifying the **encoded byte length** (max `65535` bytes).
2. Modified UTF-8 payload (iterating UTF-16 code units `str.charCodeAt(i)`):
   - `0x0001..0x007F` → 1 byte: `u`
   - `0x0000` or `0x0080..0x07FF` → 2 bytes: `0xC0 | ((u >> 6) & 0x1F)`, `0x80 | (u & 0x3F)` (note: NUL `U+0000` is `0xC0 0x80`, NOT `0x00`)
   - `0x0800..0xFFFF` (including UTF-16 surrogate halves `0xD800..0xDFFF`, producing 6-byte CESU-8 for emoji/supplementary characters!) → 3 bytes: `0xE0 | ((u >> 12) & 0x0F)`, `0x80 | ((u >> 6) & 0x3F)`, `0x80 | (u & 0x3F)`

```ts
export function writeModifiedUTF(out: number[], str: string): void {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i); // UTF-16 code unit (matches Java char)
    if (c >= 0x0001 && c <= 0x007f) {
      bytes.push(c);
    } else if (c > 0x07ff) {
      bytes.push(0xe0 | ((c >> 12) & 0x0f));
      bytes.push(0x80 | ((c >> 6) & 0x3f));
      bytes.push(0x80 | (c & 0x3f));
    } else {
      // c === 0x0000 or 0x0080..0x07FF
      bytes.push(0xc0 | ((c >> 6) & 0x1f));
      bytes.push(0x80 | (c & 0x3f));
    }
  }
  if (bytes.length > 0xffff) {
    throw new RangeError(`Modified UTF-8 string exceeds 65535 bytes: ${bytes.length}`);
  }
  out.push((bytes.length >>> 8) & 0xff, bytes.length & 0xff);
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
}

export function readModifiedUTF(buf: Uint8Array, state: { offset: number }): string {
  if (state.offset + 2 > buf.length) throw new Error('Unexpected EOF reading UTF length');
  const byteLen = (buf[state.offset] << 8) | buf[state.offset + 1];
  state.offset += 2;
  const end = state.offset + byteLen;
  if (end > buf.length) throw new Error('Unexpected EOF reading UTF payload');

  const units: number[] = [];
  while (state.offset < end) {
    const b1 = buf[state.offset++];
    if ((b1 & 0x80) === 0) {
      units.push(b1);
    } else if ((b1 & 0xe0) === 0xc0) {
      const b2 = buf[state.offset++];
      units.push(((b1 & 0x1f) << 6) | (b2 & 0x3f));
    } else if ((b1 & 0xf0) === 0xe0) {
      const b2 = buf[state.offset++];
      const b3 = buf[state.offset++];
      units.push(((b1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
    } else {
      throw new Error(`Invalid Modified UTF-8 lead byte: 0x${b1.toString(16)}`);
    }
  }
  // Chunked String.fromCharCode avoids call stack overflow on large strings
  let result = '';
  for (let i = 0; i < units.length; i += 8192) {
    result += String.fromCharCode(...units.slice(i, i + 8192));
  }
  return result;
}
```

#### C. Zlib Compression Framing

- **Writer**: Compresses the full uncompressed object buffer (`typeByte || payload`) with standard RFC 1950 **zlib** (`java.util.zip.DeflaterOutputStream` with default compression level `6` / `zlib.deflateSync(rawBytes, { level: 6 })` in Node.js — produces `0x78 0x9C` header + deflate stream + 4-byte Adler-32 checksum).
- **Reader**: Attempts `zlib.inflateSync(fileBytes)`. If decompression throws (e.g., uncompressed legacy/test object), falls back to parsing `fileBytes` directly as raw uncompressed bytes (matching IntelliJ's `try { InflaterInputStream } catch { rawBytes }`).

---

### 1.3 Object Type 1 — BLOB (`BLOB_TYPE = 1`)

Stores a single `FileEntry` (`content: string`, `metadata: Record<string, boolean | string | number>`).

#### Hash Formula (**CRITICAL: Special `preferredHash` — NOT SHA-256 of raw bytes!**)

Unlike Snapshots and Commits, a Blob's hash is computed over its **logical content + sorted metadata string**, NOT over its serialized binary payload:

1. Sort `Object.entries(entry.metadata)` lexicographically by key (`keyA < keyB ? -1 : keyA > keyB ? 1 : 0`, matching Java/Kotlin UTF-16 `String.compareTo`).
2. Format each entry as `` `${key}=${value}` `` (booleans as `"true"` / `"false"`, integers as decimal strings).
3. Join formatted entries with `", "` (comma + single space, Kotlin's default `joinToString()`). If metadata is empty, `metaStr = ""`.
4. Concatenate **directly with NO separator**: `hashInput = entry.content + metaStr`.
5. Compute `blobHash = sha256(standardUTF8(hashInput)).toLowerCase()` (64-char hex).

```ts
import { createHash } from 'node:crypto';

export function computeBlobHash(content: string, metadata: Record<string, boolean | string | number>): string {
  const metaStr = Object.entries(metadata)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(', ');
  return createHash('sha256')
    .update(Buffer.from(content + metaStr, 'utf8'))
    .digest('hex');
}
```

#### Uncompressed Binary Layout

| Offset / Order | Type | Field | Constraints & Notes |
| :--- | :--- | :--- | :--- |
| 1 | `uint8` | `objectType` | Always `0x01` (`BLOB_TYPE`). |
| 2 | `writeUTF` | `storedHash` | The 64-char `blobHash` computed above (self-embedded). |
| 3 | `writeVarInt` | `contentByteLength` | Byte length of standard UTF-8 `content`. Must satisfy `0 <= len <= 104_857_600` (`MAX_BLOB_SIZE` = 100 MiB). |
| 4 | `byte[len]` | `contentBytes` | **Standard UTF-8** bytes (`StandardCharsets.UTF_8`, NOT Modified UTF-8!). For binary files, `content` is an RFC 4648 Base64 string without line breaks (see below). |
| 5 | `writeVarInt` | `metadataCount` | Number of entries in `metadata`. |
| 6 | Repeated `metadataCount` times | `(key, valueType, value?)` | Written in map iteration order. See value tag table below. |

**Metadata Entry Encoding:**

| `valueType` (`uint8`) | Meaning | Payload After Tag |
| :--- | :--- | :--- |
| `0` (`0x00`) | `Boolean(false)` | *(none — 0 bytes)* |
| `1` (`0x01`) | `Boolean(true)` | *(none — 0 bytes)* |
| `2` (`0x02`) | `String` (also fallback for any non-Boolean/non-Number) | `writeUTF(String(value))` |
| `3` (`0x03`) | `Number` (signed 64-bit integer) | `writeUTF(String(value))` |

> **Bytecode Quirk Warning for Tag `3`**: Decompiled `FileBasedFrameworkStorage.readBlob` executes `input.readUTF().toLongOrNull() ?: input.readUTF()`. If a non-integer float string (e.g., `"1.5"`) is tagged `3`, IntelliJ calls `readUTF()` a **second time** and corrupts stream alignment! **Rule**: Emit tag `3` ONLY for safe integer values (`Number.isSafeInteger(v)` or `bigint`), and emit tag `2` (`String`) for everything else.

#### `FileEntry` Sparse Metadata Keys & Defaults

To keep blobs compact, `FileEntry.create()` omits keys equal to their defaults:

| Key | Type | Default (Omitted When Equal) | Stored Value When Non-Default |
| :--- | :--- | :--- | :--- |
| `visible` | `boolean` | `true` | `false` (`0x00`) |
| `editable` | `boolean` | `true` | `false` (`0x00`) |
| `propagatable` | `boolean` | `true` | `false` (`0x00`) |
| `highlightLevel` | `string` | `"ALL_PROBLEMS"` | e.g. `"NONE"`, `"TEMPORARY_SUPPRESSION"` (`0x02`) |
| `learnerModified` | `boolean` | *(absent / `false`)* | `true` (`0x01`) — set by IntelliJ only in `updateUserChanges()`, and safely usable by Hyperskill Anywhere |

#### Test File Path Heuristic (`FileEntry.Companion.isTestFilePath`)

Used when inferring `FileEntry` metadata without an explicit `TaskFile`:
A normalized `/` path `p` (with basename `fileName`) is treated as a test file if **any** of the following holds:
1. `p` is inside a configured `testDirs` entry (`p === dir || p.startsWith(dir + '/')`).
2. `fileName === 'tests.py'`
3. `fileName.startsWith('test_')`
4. `fileName.endsWith('_test.py')`
5. `fileName.endsWith('Test.java') || fileName.endsWith('Test.kt') || fileName.endsWith('Tests.java') || fileName.endsWith('Tests.kt')`
6. `fileName === '__init__.py' && (p.includes('/test') || p.startsWith('test'))`

#### Binary vs. Text Content Encoding (`OpenApiExtKt` & `VirtualFileExt`)

- **Text files**: Stored as plain UTF-8 text (with `\n` line endings normalized in memory by IntelliJ documents; preserve raw text as read).
- **Binary files**: Encoded as standard RFC 4648 Base64 without line breaks (`Buffer.from(bytes).toString('base64')`, matching Apache Commons `Base64.encodeBase64String`).
- **Binary file size limit**: `1_048_576` bytes (`1 MiB`, `FileUtilsKt.getBinaryFileLimit()`).
- **Binary detection rules (`shouldEncodeFileContentByPath`)**:
  - Common binary extensions (case-insensitive): `png`, `jpg`, `jpeg`, `gif`, `bmp`, `ico`, `svg`, `webp`, `tiff`, `tif`, `zip`, `jar`, `tar`, `gz`, `bz2`, `7z`, `rar`, `exe`, `dll`, `so`, `dylib`, `class`, `mp3`, `mp4`, `avi`, `mov`, `wav`, `ogg`, `flac`, `pdf`, `doc`, `docx`, `xls`, `xlsx`, `ppt`, `pptx`, `bin`, `dat`, `db`, `sqlite`.
  - Font extensions: `ttf`, `otf`, `ttc`, `woff`, `woff2`.
  - Git loose object filenames: length `38` or `40` matching `/^[a-z0-9]+$/`.
  - MIME types starting with `image/`, `audio/`, `video/`, `application/`, or `font/`.

---

### 1.4 Object Type 2 — SNAPSHOT (`SNAPSHOT_TYPE = 2`)

Maps task-relative file paths (forward-slash separated, e.g., `src/battleship/Main.java`, `test/Tests.java`) to Blob hashes.

#### Uncompressed Binary Layout

| Order | Type | Field | Constraints & Notes |
| :--- | :--- | :--- | :--- |
| 1 | `uint8` | `objectType` | Always `0x02` (`SNAPSHOT_TYPE`). |
| 2 | `writeVarInt` | `entryCount` | Must satisfy `0 <= entryCount <= 10_000` (`MAX_SNAPSHOT_SIZE`). |
| 3 | Repeated `entryCount` times | `(path, blobHash)` | `writeUTF(relativePath)` followed by `writeUTF(blobHash)`. Preserves insertion order. |

#### Hash Formula

```ts
snapshotHash = sha256(rawUncompressedSnapshotBytes).toLowerCase(); // Includes leading 0x02 byte!
```

---

### 1.5 Object Type 3 — COMMIT (`COMMIT_TYPE = 3`)

Represents an immutable node in the stage history DAG pointing to one Snapshot and `0..N` parent Commits.

#### Uncompressed Binary Layout

| Order | Type | Field | Constraints & Notes |
| :--- | :--- | :--- | :--- |
| 1 | `uint8` | `objectType` | Always `0x03` (`COMMIT_TYPE`). |
| 2 | `writeUTF` | `snapshotHash` | 64-char hex hash of the Snapshot object. |
| 3 | `writeVarInt` | `parentCount` | `0` for root commit, `1` for normal commit, `2` for merge commit (`[targetRefCommit, sourceRefCommit]`). |
| 4 | Repeated `parentCount` times | `parentHash` | `writeUTF(parentHash)`. |
| 5 | `writeVarLong` | `timestampMs` | UTC Unix epoch milliseconds (`Date.now()`). Encoded with 6-bit `writeVarLong`! |
| 6 | `writeUTF` | `message` | Commit message string. **Reader Compatibility**: if EOF occurs before reading `message`, default `message = ""`. |

#### Hash Formula

```ts
commitHash = sha256(rawUncompressedCommitBytes).toLowerCase(); // Includes leading 0x03 byte!
```

#### Deduplication & DAG Semantics

- **`saveSnapshot(ref, entries, parentRef?, message)`**:
  1. Persist each `FileEntry` as a Blob → build `snapshotMap` → persist Snapshot (`snapshotHash`).
  2. Resolve `existingCommitHash = resolveRef(ref)`.
  3. Compute `parentCommitHash = existingCommitHash ?? (parentRef ? resolveRef(parentRef) : null)`.
  4. **Deduplication check**: If `existingCommitHash !== null && parentCommitHash !== null` AND `getCommit(parentCommitHash).snapshotHash === snapshotHash`, return `false` (**no new commit created**, ref unchanged).
  5. Otherwise, write Commit with `parents = parentCommitHash ? [parentCommitHash] : []`, `timestamp = Date.now()`, `message`, update `refs/<ref>` atomically, and return `true`.
- **`saveMergeSnapshot(ref, entries, parentRefs, message)`**:
  1. Persist all Blobs and Snapshot (`snapshotHash`).
  2. Resolve `parentHashes = parentRefs.map(r => resolveRef(r)).filter(Boolean)`.
  3. **Does NOT deduplicate** — always writes a new merge Commit and updates `refs/<ref>`.
- **`isAncestor(potentialAncestorHash, descendantHash)`**:
  - Standard BFS starting from `descendantHash` walking `commit.parentHashes` (using a `Set<string>` for visited nodes). Returns `true` if `potentialAncestorHash === descendantHash` or is reached during BFS; returns `false` if either hash is `null` or unreachable.

---

### 1.6 Verified Binary Test Vectors

All test vectors below are generated with the exact serializer verified against 2,144/2,144 live IntelliJ objects:

#### Vector 1: Blob with Empty Metadata
- `content`: `"public class Main {}\n"` (21 bytes UTF-8)
- `metadata`: `{}`
- `hashInput`: `"public class Main {}\n"`
- `blobHash`: `195519edc0c6ab625990061794153d9057728c04b11285ee6f41978969a8d9d4`
- Uncompressed raw hex (90 bytes):
```text
01 0040 3139353531396564633063366162363235393930303631373934313533643930
3537373238633034623131323835656536663431393738393639613864396434
15 7075626c696320636c617373204d61696e207b7d0a 00
```

#### Vector 2: Blob with Non-Default Metadata (Test File)
- `content`: `"class Tests {}\n"` (15 bytes UTF-8)
- `metadata` (insertion order): `{ visible: false, editable: false, propagatable: false }`
- `hashInput` (sorted keys!): `"class Tests {}\neditable=false, propagatable=false, visible=false"`
- `blobHash`: `f3f44870e4302f22f2cc17d11e74ed178962d6d300a83a64d9d1d7a66e9b4ad3`
- Uncompressed raw hex (120 bytes):
```text
01 0040 6633663434383730653433303266323266326363313764313165373465643137
3839363264366433303061383361363464396431643761363665396234616433
0f 636c617373205465737473207b7d0a
03
  0007 76697369626c65 00
  0008 6564697461626c65 00
  000c 70726f706167617461626c65 00
```

#### Vector 3: Snapshot Referencing Vectors 1 & 2
- Entries: `{ "src/Main.java": blob1Hash, "test/Tests.java": blob2Hash }`
- `snapshotHash`: `da94d44473ee3a1d34efc0045cb15c7518feb915c5dd6b053f2d89e483812752`
- Uncompressed raw hex (166 bytes):
```text
02 02
  000d 7372632f4d61696e2e6a617661
  0040 3139353531396564633063366162363235393930303631373934313533643930
       3537373238633034623131323835656536663431393738393639613864396434
  000f 746573742f54657374732e6a617661
  0040 6633663434383730653433303266323266326363313764313165373465643137
       3839363264366433303061383361363464396431643761363665396234616433
```

#### Vector 4: Root Commit Referencing Vector 3
- `snapshotHash`: `da94d44473ee3a1d34efc0045cb15c7518feb915c5dd6b053f2d89e483812752`
- `parentHashes`: `[]`
- `timestampMs`: `1796716024351n`
- `message`: `"Initial stage"`
- `commitHash`: `248658c026c740b95d7c7250a8454eec413526258e9aa321567f16d5116654bf`
- Uncompressed raw hex (90 bytes):
```text
03
  0040 6461393464343434373365653361316433346566633030343563623135633735
       3138666562393135633564643662303533663264383965343833383132373532
  00
  dfc8ede7d4c91a
  000d 496e697469616c207374616765
```

---

### 1.7 TypeScript `StorageV3` Interface

```ts
export type FileEntryMetadataValue = boolean | string | number;

export interface FileEntry {
  content: string; // UTF-8 text OR RFC 4648 Base64 string for binary files
  metadata: Record<string, FileEntryMetadataValue>;
}

export interface StorageCommit {
  hash: string;
  snapshotHash: string;
  parentHashes: string[];
  timestampMs: number; // Safe up to year 287,396; decode via BigInt then Number()
  message: string;
}

export interface RefInfo {
  ref: string;
  commitHash: string;
  commit: StorageCommit;
  isHead: boolean;
}

export interface StorageV3 {
  readonly baseDir: string; // <projectRoot>/.idea/frameworkLessonHistory/storage_v3
  init(): Promise<void>;    // Ensures version="3", refs/, objects/
  getHead(): Promise<string | null>;
  setHead(ref: string | null): Promise<void>;
  hasRef(ref: string): Promise<boolean>;
  resolveRef(ref: string): Promise<string | null>;
  getAllRefNames(): Promise<string[]>;
  getAllRefs(): Promise<RefInfo[]>;
  getCommit(hash: string): Promise<StorageCommit>;
  getSnapshotByHash(snapshotHash: string): Promise<Map<string, FileEntry>>;
  getSnapshot(ref: string): Promise<Map<string, FileEntry> | null>;
  saveSnapshot(ref: string, entries: Map<string, FileEntry>, parentRef?: string | null, message?: string): Promise<boolean>;
  saveMergeSnapshot(ref: string, entries: Map<string, FileEntry>, parentRefs: string[], message?: string): Promise<string>;
  isAncestor(potentialAncestorHash: string | null, descendantHash: string | null): Promise<boolean>;
  isRefAncestor(potentialAncestorRef: string, descendantRef: string): Promise<boolean>;
}
```

---

## 2. YAML Course / Lesson / Task Format & Scaffolding (`hs-edu-format`)

### 2.1 Global YAML Serialization Conventions (`YamlMapper`)

All YAML configuration files follow `org.hyperskill.academy.learning.yaml.YamlMapper`:

- **Format Version**: `CURRENT_YAML_VERSION = 5` (emitted on `course-info.yaml` via `YamlVersionWriter`).
- **Naming Strategy**: `snake_case`.
- **YAML Formatting**:
  - `WRITE_DOC_START_MARKER = false` (no leading `---`)
  - `USE_NATIVE_TYPE_ID = false`
  - `MINIMIZE_QUOTES = true` (plain scalars unless quoting is required)
  - `LITERAL_BLOCK_STYLE = true` (`|` for multiline strings such as `summary` or `feedback.message`)
  - `EMPTY_STRING_AS_NULL = true` on parse
  - `Include.NON_EMPTY` global default (individual properties override with `ALWAYS`, `NON_NULL`, `NON_DEFAULT`, or custom filters)
  - `FAIL_ON_UNKNOWN_PROPERTIES = false` (and `Course` / `Task` capture unknown keys via `@JsonAnySetter`/`@JsonAnyGetter` to preserve forward-compatible fields!)
  - Line endings: `\n` (LF).
- **Date Format**: `"EEE, dd MMM yyyy HH:mm:ss zzz"` in `Locale.ENGLISH` UTC, e.g.:
  `"Sun, 13 Dec 2026 12:18:30 UTC"`.

---

### 2.2 Author Contents Storage (`.idea/.author_contents_storage_db`)

Starting in **YAML v5**, student projects no longer inline author template file contents (`text:` / `encrypted_text:`) inside `task-info.yaml` or `course-info.yaml`. Instead, IntelliJ persists original author templates in a SQLite database at `<projectRoot>/.idea/.author_contents_storage_db` (`SQLiteLearningObjectsStorage`):

```sql
CREATE TABLE IF NOT EXISTS Contents (
    key   TEXT PRIMARY KEY,
    value BLOB
);
```

- **Key Format**:
  - For a `TaskFile`: `${task.pathInCourse}/${taskFile.name}` (e.g., `Battleship with Java/Create the field/src/battleship/Main.java`, `Battleship with Java/Create the field/test/Tests.java`).
  - For a course `additional_files` entry: `${eduFile.name}` (e.g., `build.gradle`, `settings.gradle`).
- **Value Format**: Raw file bytes (`UTF-8` bytes for textual files; raw binary bytes for binary files).
- **Why this matters for Hyperskill Anywhere**:
  1. When reading an IntelliJ project, original author templates (including test files for non-active stages!) live in `.idea/.author_contents_storage_db` (or can be refreshed from the Hyperskill Steps API if missing).
  2. When scaffolding a new project, writing original author templates into `.idea/.author_contents_storage_db` keeps `task-info.yaml` concise and enables IntelliJ to open the project seamlessly, **AND** gives Hyperskill Anywhere an authoritative template manifest to prevent Bug A!

---

### 2.3 Exact YAML File Schemas

#### A. `course-info.yaml` (Project Root)

Defined by `CourseYamlMixin` + `RemoteCourseYamlMixin` + `YamlVersionWriter`.

**Property Order**: `type`, `title`, `language`, `summary`, `programming_language`, `programming_language_version`, `environment`, `solutions_hidden`, `content`, `feedback_link`, `tags`, `environment_settings`, `additional_files`, `custom_content_path`, `mode`, `yaml_version` (plus any preserved unknown keys).

```ts
export interface CourseInfoYaml {
  type: 'hyperskill';                     // Always "hyperskill" for Hyperskill projects
  title: string;                          // Course/project display title, e.g. "Battleship with Java"
  language: string;                       // English display name of ISO language, e.g. "English" (from Locale("en"))
  summary: string;                        // Multiline HTML/text description (literal block `|`)
  programming_language: string;           // Display name mapped via Language table, e.g. "Java", "Python", "Kotlin", "Go", "Rust"
  programming_language_version?: string;  // e.g. "11", "3.12" (omitted if null)
  environment?: string;                   // Omitted if empty string; e.g. "Gradle", "unittest", "Android"
  solutions_hidden?: boolean;             // Omitted if false (NON_DEFAULT)
  content?: string[];                     // Ordered list of top-level section/lesson directory names
  feedback_link?: string;                 // Omitted if null
  tags?: string[];                        // Omitted if empty
  environment_settings?: Record<string, string>; // Omitted if empty
  additional_files: AdditionalFileYaml[]; // ALWAYS serialized (even if `[]`)
  custom_content_path?: string;           // Omitted if empty
  disabled_features?: string[];           // Omitted if empty
  mode?: 'Study' | 'Course Creator';      // Omitted if default or "Study" when NON_DEFAULT? Note: Student mode is written as "Study" in live projects when CourseMode differs from constructor default
  yaml_version: 5;                        // Virtual property always written as 5
}

export interface AdditionalFileYaml {
  name: string;        // Project-relative path using `/`, e.g. "build.gradle", "settings.gradle"
  visible?: boolean;   // Omitted when false (NON_DEFAULT)
  is_binary?: boolean; // Omitted unless true (IsBinaryFilter)
}
```

#### B. `course-remote-info.yaml` (Project Root)

Defined by `HyperskillCourseMixin`, `HyperskillProjectMixin`, `HyperskillStageMixin` + `HyperskillStage`, and `HyperskillTopicMixin`.

**Property Order**: `hyperskill_project`, `update_date`, `stages`, `topics`.

```ts
export interface CourseRemoteInfoYaml {
  hyperskill_project: {
    id: number;                // Hyperskill project ID, e.g. 125
    ide_files: string;         // URL to additional_files.json, e.g. "https://hyperskill.org/api/projects/125/additional-files/additional_files.json"
    is_template_based: boolean;// CRITICAL: controls propagateFilesOnNavigation!
    use_ide: boolean;          // true for IDE projects
  };
  update_date: string;         // "EEE, dd MMM yyyy HH:mm:ss zzz" (UTC)
  stages: Array<{
    id: number;                // Stage ID -> used for storage_v3 ref name `stage_${id}`!
    step: number;              // Hyperskill step ID -> matches stage's task-remote-info.yaml `id`
    is_completed: boolean;     // Inherited from HyperskillStage @JsonProperty("is_completed")
  }>;
  topics: Record<string, Array<{ // Keys are 0-based stage indices ("0", "1", ...)
    title: string;
    theory_id: number | null;
  }>>;
}
```

> **Verified Quirk**: `HyperskillStageMixin` declares `@JsonPropertyOrder({"id", "step"})` and ignores `title`, but does NOT ignore `isCompleted` on `HyperskillStage`, so Jackson serializes `is_completed: true|false` after `step` on every stage entry.

#### C. `lesson-info.yaml` (`<projectRoot>/<lessonDir>/lesson-info.yaml`)

Defined by `FrameworkLessonYamlMixin` (extends `LessonYamlMixin`).

**Property Order**: `type`, `custom_name`, `content`, `is_template_based`, `tags`.

```ts
export interface LessonInfoYaml {
  type?: 'framework';        // Present and equal to "framework" for FrameworkLesson; omitted for plain Lesson
  custom_name?: string;      // Omitted if null
  content: string[];         // Ordered list of stage/task directory names (1-based task.index = array index + 1)
  is_template_based?: false; // Omitted when `true` via TrueValueFilter! Explicitly `false` only if lesson.isTemplateBased === false
  tags?: string[];           // Omitted if empty
  // Legacy read-only field: `current_task?: number` (ignored on write in YAML v5; active stage lives in storage_v3/HEAD!)
}
```

> **CRITICAL SUBTLETY (`is_template_based` on Lesson vs. Project)**:
> On `FrameworkLesson`, `isTemplateBased` defaults to `true`, so `lesson-info.yaml` omits `is_template_based`. However, `LessonExtKt.getPropagateFilesOnNavigation()` evaluates:
> ```ts
> const propagateFilesOnNavigation =
>   !lesson.isTemplateBased || (course.type === 'hyperskill' && !course.hyperskillProject.isTemplateBased);
> ```
> Therefore, for Hyperskill projects with `hyperskill_project.is_template_based: false` (e.g., Battleship with Java), `propagateFilesOnNavigation` is **`true`** even though `lesson-info.yaml` omits `is_template_based`!

#### D. `task-info.yaml` (`<projectRoot>/<lessonDir>/<stageDir>/task-info.yaml`)

Defined by `StudentTaskYamlMixin` → `TaskYamlMixin` (plus task-type-specific subclasses `RemoteEduTaskYamlMixin`, `CodeTaskYamlMixin`, `TheoryTaskYamlUtil`), `StudentTaskFileYamlMixin` → `TaskFileYamlMixin`, and `FeedbackYamlMixin`.

**Property Order**: `type`, `custom_name`, `files`, `feedback_link`, `[check_profile | solution_hidden]`, `status`, `feedback`, `record`, `tags`, `[post_submission_on_open]`.

```ts
export type TaskType =
  | 'edu'
  | 'remote_edu'
  | 'output'
  | 'theory'
  | 'ide'
  | 'code'
  | 'unsupported'
  | string; // QuizTask block names (e.g., "choice", "number", "string", "html", "sql")

export type CheckStatus = 'Unchecked' | 'Solved' | 'Failed';

export type ErrorHighlightLevel = 'ALL_PROBLEMS' | 'NONE' | 'TEMPORARY_SUPPRESSION';

export interface TaskFileYaml {
  name: string;                           // Relative to `<lesson>/task/`, `/` separators (e.g. "src/battleship/Main.java")
  visible: boolean;                       // Always serialized (true = learner file, false = hidden/test file)
  editable?: boolean;                     // Omitted when `true` (TrueValueFilter); `false` makes file read-only
  propagatable?: boolean;                 // Omitted when `true` (TrueValueFilter); `false` marks non-propagatable
  highlight_level?: ErrorHighlightLevel;  // Omitted when `ALL_PROBLEMS`
  text?: string;                          // Omitted in YAML v5 when SQLite storage is used (`writeTextInYaml = false`)
  is_binary?: boolean;                    // Omitted unless `true`
  learner_created: boolean;               // ALWAYS serialized (`Include.ALWAYS`): `false` = author template, `true` = learner created
}

export interface CheckFeedbackYaml {
  message: string;     // ALWAYS serialized (may be empty string "")
  time?: string;       // "EEE, dd MMM yyyy HH:mm:ss zzz" UTC (omitted if null)
  expected?: string;   // Omitted if null
  actual?: string;     // Omitted if null
}

export interface TaskInfoYaml {
  type: TaskType;
  custom_name?: string;
  files: TaskFileYaml[];
  feedback_link?: string;        // e.g. "https://hyperskill.org/projects/125/stages/663/implement#comment"
  check_profile?: string;        // RemoteEduTask only (omitted if empty)
  submission_language?: string;  // CodeTask only (omitted if null)
  post_submission_on_open?: boolean; // TheoryTask only (omitted if default true)
  status: CheckStatus;           // ALWAYS serialized ("Unchecked" | "Solved" | "Failed")
  feedback?: CheckFeedbackYaml;  // Omitted if null
  record?: number;               // Legacy storage_v1/v2 record index; `-1` when migrated to storage_v3!
  tags?: string[];               // Omitted if empty
}
```

> **Verified Jackson Mixin Quirk (`record: -1`)**: `StudentTaskYamlMixin` annotates `getRecord()` with `@JsonIgnore` and `setRecord()` with `@JsonSetter("record")`, intending to stop writing `record`. However, its superclass `TaskYamlMixin` annotates the private field `record` directly with `@JsonProperty("record") @JsonInclude(Include.NON_DEFAULT)`. Because `Task.record` is initialized to `-1` (≠ JVM primitive default `0`), IntelliJ still emits `record: -1` in live `task-info.yaml` files. Hyperskill Anywhere MUST accept `record` on read (ignoring `-1` when `storage_v3` is present) and SHOULD emit `record: -1` for clean diff parity with IntelliJ.

#### E. `task-remote-info.yaml` (`<projectRoot>/<lessonDir>/<stageDir>/task-remote-info.yaml`)

Defined by `RemoteStudyItemYamlMixin`:

```ts
export interface TaskRemoteInfoYaml {
  id: number;           // Hyperskill step ID (matches stages[i].step in course-remote-info.yaml)
  update_date?: string; // "EEE, dd MMM yyyy HH:mm:ss zzz" UTC (omitted if epoch 0)
}
```

#### F. `task.html` / `task.md` (`<projectRoot>/<lessonDir>/<stageDir>/task.html`)

- Hyperskill tasks use `DescriptionFormat.HTML` → filename `task.html` (Markdown tasks use `task.md`).
- `HyperskillTaskBuilder` wraps the raw step HTML text inside:
  ```html
  <div class="step-text">
  ...step.block.text...
  </div>
  ```

---

### 2.4 `FrameworkLesson` Disk Directory Layout

A Hyperskill project course contains a single primary `FrameworkLesson` (named identically to the project title) plus optional topic problem lessons (`Topics/...`). Inside a `FrameworkLesson`, **stage metadata directories are completely separated from the active working directory `task/`**:

```text
<projectRoot>/
├── .idea/
│   ├── .author_contents_storage_db       # SQLite template store (YAML v5)
│   └── frameworkLessonHistory/
│       └── storage_v3/                   # Git-like stage snapshot DAG
├── build.gradle                          # From Hyperskill additional_files (or template)
├── settings.gradle                       # Dynamically includes every dir with `src/` or `test/`
├── gradle/ & gradlew / gradlew.bat       # Gradle wrapper (JVM projects)
├── util/                                 # Shared Gradle `:util` subproject (hs-test dependency)
│   └── src/
├── course-info.yaml
├── course-remote-info.yaml
└── <Project Title>/                      # FrameworkLesson directory (e.g. "Battleship with Java")
    ├── lesson-info.yaml                  # type: framework, content: [Stage 1, Stage 2, ...]
    ├── <Stage 1 Title>/                  # Config & description ONLY (no src/ or test/!)
    │   ├── task-info.yaml
    │   ├── task-remote-info.yaml
    │   └── task.html
    ├── <Stage 2 Title>/
    │   ├── task-info.yaml
    │   ├── task-remote-info.yaml
    │   └── task.html
    ├── ...
    └── task/                             # ACTIVE STAGE working directory (shared across ALL stages!)
        ├── src/
        │   └── battleship/
        │       └── Main.java             # Propagatable learner files
        └── test/
            └── Tests.java                # Non-propagatable stage-specific test suite
```

**Active Stage Resolution on Project Open (`syncCurrentTaskIndexFromStorage`)**:
1. Read `storage_v3/HEAD`.
2. Find the task in the `FrameworkLesson` whose `getStorageRef(course, task) === headRef`.
3. If `HEAD` is absent or unmatched, fall back to the first task whose `status !== 'Solved'`, or the last task if all are solved.
4. `task/` on disk ALWAYS reflects the resolved active stage.

---

### 2.5 Project Scaffolding Pipeline from Hyperskill API Data

Derived from `HyperskillConnector.loadStages()`, `getLesson()`, `loadAndFillAdditionalCourseInfo()`, `StepikTaskBuilder`, `HyperskillTaskBuilder`, `GeneratorUtils`, and `GradleCourseProjectGenerator`:

1. **Fetch Project Metadata**: Load `HyperskillProject` (`id`, `title`, `description`, `language`, `environment`, `ide_files`, `is_template_based`, `use_ide`).
2. **Fetch Ordered Stages**: Paginate stages for `projectId` → `course.stages: HyperskillStage[]` (`id`, `title`, `step`, `is_completed`).
3. **Fetch Step Sources**: Batch-fetch `StepSource` objects for all stage `step` IDs.
4. **Build `FrameworkLesson` & Tasks**:
   - Create `FrameworkLesson` (`name = course.name`, `index = 1`).
   - For each `StepSource`, instantiate `Task` via `HyperskillTaskBuilder` / `StepikTaskBuilder`:
     - Map `block.name`: `"pycharm"` → `edu` / `ide` / `output` / `remote_edu` / `theory` (per `options.task_type`), `"code"` → `CodeTask`, `"text"` → `TheoryTask`, quiz block names → `QuizTask`, fallback → `UnsupportedTask`.
     - Populate `TaskFile` list from `options.files` (each with `name`, `text`, `is_visible`, `is_editable`, `is_propagatable`, `is_binary`). If empty, create a mock task file using the language configurator's `sourceDir` + mock template.
     - Assign `task.name = stages[i].title`, `task.index = i + 1`, `task.feedbackLink = "https://hyperskill.org/projects/${projectId}/stages/${stages[i].id}/implement#comment"`.
5. **Fetch Additional Course Files**:
   - Request `ide_files` (`additional_files.json`) → `CourseAdditionalInfo` (`additional_files`, `solutions_hidden`).
   - For Gradle projects, `GradleScriptMigration` updates legacy plugin coordinates if needed.
   - If the remote response lacks `build.gradle` / `settings.gradle`, generate from built-in language templates (`hyperskill-java-build.gradle.ft`, `hyperskill-settings.gradle.ft`, etc.) and create `util/src`.
6. **Materialize Files to Disk (`GeneratorUtils.createCourse`)**:
   - Write all `course.additionalFiles` at `<projectRoot>/`.
   - Create `<projectRoot>/<lessonDir>/`.
   - For **every stage `i` (`1..N`)**:
     - Create `<lessonDir>/<stageDir>/` with `task.html`, `task-info.yaml`, `task-remote-info.yaml`.
     - Persist every author `TaskFile` content into `.idea/.author_contents_storage_db` under key `<lessonDir>/<stageDir>/<file.name>`.
   - **ONLY for stage 1** (`task.index === 1`, or the initially targeted stage if jumping ahead): create `<lessonDir>/task/` and write its `TaskFile` contents to disk (setting read-only permissions for `editable === false` files).
   - Write `course-info.yaml`, `course-remote-info.yaml`, `lesson-info.yaml`.
7. **Initialize `storage_v3`**:
   - Create `storage_v3/version = "3"`, save initial snapshot for stage 1's ref (`stage_<id>`) with message `"Initial stage"` (or on first visit), and set `HEAD = stage_<id>`.
8. **Optional Background Fetch**: Load `topics` per stage (`taskToTopics` keyed by 0-based stage index) and rewrite `course-remote-info.yaml`.

#### Gradle `settings.gradle` Module Discovery & Phantom-Subproject Hazard

`hyperskill-settings.gradle.ft` uses `sanitizeName`:
```ts
export function sanitizeGradleName(name: string): string {
  return name
    .replace(/[ /\\:<>\"?*|()]/g, '_')
    .replace(/(^[.]+)|([.]+$)/g, '');
}
```
And dynamically registers every directory under `<projectRoot>` (excluding paths containing `.idea`) that contains a child directory named `src` or `test` as Gradle subproject `:${relativeParts.map(sanitizeGradleName).join('-')}` (e.g., `:Battleship_with_Java-task`), plus `include 'util'`.

> **CRITICAL IMPLEMENTATION HAZARD**:
> Because `settings.gradle` uses `eachDirRecurse` checking ONLY `!it.path.contains(".idea")` and `src`/`test` existence:
> 1. **NEVER** create backup/temp directories containing `src/` or `test/` anywhere inside `<projectRoot>` outside `.idea/`!
> 2. **ALWAYS** run Gradle tasks qualified to the exact task subproject (e.g., `./gradlew :Battleship_with_Java-task:test`), NEVER unqualified `./gradlew test` or `./gradlew compileTestJava` (which can accidentally match `task/build/classes/java/test` as a phantom subproject after compilation!).

---

## 3. Framework Lesson Stage Switching, Propagation & Conflict Resolution

Reverse-engineered from `FrameworkLessonManagerImpl.java` (2,338 lines + bytecode verification), `UserChangesKt.java`, `LessonExtKt.java`, `TaskFileExt.java`, `NavigationUtils.java`, and `PropagationConflictDialog.java`.

### 3.1 Core Definitions & Classification Rules

#### A. Does a Lesson Propagate Learner Code?

```ts
export function shouldPropagateFilesOnNavigation(course: Course, lesson: FrameworkLesson): boolean {
  return !lesson.isTemplateBased || (course.type === 'hyperskill' && !course.hyperskillProject.isTemplateBased);
}
```

#### B. Propagatable vs. Non-Propagatable Files (`TaskFileExt.shouldBePropagated` + `split`)

> **CRITICAL DISCOVERY**: IntelliJ's `TaskFileExt.shouldBePropagated(taskFile)` checks `taskFile.isEditable && taskFile.isVisible` — it does **NOT** check `taskFile.isPropagatable` directly! Additionally, `FrameworkLessonManagerImpl.split()` explicitly classifies any file inside `testDirs` or matching `FileEntry.isTestFilePath()` as **non-propagatable** even if `visible: true`.

For any file at task-relative path `p`:
- **Excluded completely from tracking**: Files matching `excludeFromArchive` (e.g. `.class`, `build/`, `.gradle/`, `.DS_Store`, `__pycache__/`, `node_modules/`, binary files `> 1 MiB` when ignored by configurator).
- **Non-Propagatable (Stage-Owned, e.g., tests & hidden/read-only scaffolding)**:
  - Any path matching `isTestFilePath(p, testDirs)`, **OR**
  - Any `TaskFile` where `!taskFile.visible || !taskFile.editable || !taskFile.propagatable` (note: checking `!propagatable` as well as `!editable || !visible` is strictly safer when `propagatable: false` is explicitly set in YAML).
- **Propagatable (Learner-Owned)**:
  - All other tracked files in `task/` (editable visible template files AND all learner-created files).

#### C. `UserChanges` Algebraic Data Type (`UserChangesKt`)

| Change Variant | Disk Effect in `<lesson>/task/` | `task-info.yaml` Effect on Target Task |
| :--- | :--- | :--- |
| `AddFile(path, content)` | Write file (create parent dirs) | None (already in target `taskFiles` or recreated non-propagatable) |
| `ChangeFile(path, content)` | Overwrite file contents | None |
| `RemoveFile(path)` | Delete file + recursively delete empty parent dirs up to `task/` | None |
| `PropagateLearnerCreatedTaskFile(path, content)` | Ensure file exists with `content` | Add `TaskFile { name: path, visible: true, learner_created: true }` to `targetTask.taskFiles` |
| `RemoveTaskFile(path)` | Delete file + empty parent dirs | Remove `path` from `targetTask.taskFiles` |

---

### 3.2 Complete Stage Navigation State Machine

When the user navigates from stage `A` (`index = i`) to stage `B` (`index = j`), `NavigationUtils.prepareFilesForTargetTask` decomposes multi-stage jumps into **sequential single-stage steps** (`delta = +1` via `prepareNextTask`, or `delta = -1` via `preparePrevTask`) until `currentTask.index === targetTask.index`.

```mermaid
flowchart TD
    Start["Step: currentTask -> targetTask (delta = +1 or -1)"] --> ResetChain{"delta < 0?"}
    ResetChain -- Yes --> ClearProp["propagationActive = null"]
    ResetChain -- No --> ReadDisk
    ClearProp --> ReadDisk["Read current propagatable disk files in task/ (LOSSLESS - Fix A)"]

    ReadDisk --> Pristine{"currentHasStorage AND\ndisk == currentTemplate AND\nstoredSnapshot != disk?"}
    Pristine -- Yes --> UseStored["effectiveCurrent = storedSnapshot\n(skip overwriting currentRef)"]
    Pristine -- No --> SaveCur["Save full snapshot to currentRef\n('Save changes before navigating...')"]
    UseStored --> LoadTgt
    SaveCur --> LoadTgt["Load targetState:\nfrom storage.getSnapshot(targetRef)\nor targetTask original templates"]

    LoadTgt --> CheckBranch{"Branch Classification"}

    CheckBranch -- "targetHasStorage AND\n!isAncestor(currentRef, targetRef) AND\ndelta == +1 AND propagate" --> B1["Branch 1: Merge / Conflict\n(calculatePropagationChanges)"]
    CheckBranch -- "!targetHasStorage AND\ndelta == +1 AND propagate" --> B2["Branch 2: First Visit\n(calculateFirstVisitChanges)"]
    CheckBranch -- "delta == -1 OR isAncestor OR !propagate" --> B3["Branch 3: Direct Restore\n(propagationActive = null;\ndiff effectiveCurrent -> targetState)"]

    B1 --> Apply
    B2 --> Apply
    B3 --> Apply["Apply UserChanges to task/\nUpdate target task-info.yaml if learner files changed"]

    Apply --> Tests["Recreate target non-propagatable/test files\nDelete stale current non-propagatable files\nSet read-only flags for editable=false"]
    Tests --> SaveTgt{"delta > 0 AND\n!mergeCommitCreated?"}
    SaveTgt -- Yes --> WriteTgtSnap["Save final disk+tests snapshot to targetRef\nparent = getParentRef(targetTask)\n('Navigate to <target>')"]
    SaveTgt -- No --> SetHead
    WriteTgtSnap --> SetHead["storage.setHead(targetRef)\nUpdate activeStageIndex in state"]
```

#### Step-by-Step Semantics of Each Branch

##### Pre-Switch Snapshot & Pristine-Template Protection
1. Read all propagatable files from `<lesson>/task/` (**WITHOUT** IntelliJ's buggy `withoutDeletedTemplateFiles` — see Section 4.1!).
2. **Pristine-Template Guard**: If `currentRef` already exists in `storage_v3`, AND the propagatable files on disk are **identical** to `currentTask`'s pristine author template, AND `storage.getSnapshot(currentRef)` differs from disk, assume disk was left untouched at template state after a reset/sync: use the stored snapshot as `effectiveCurrent` and do NOT overwrite `currentRef`.
3. Otherwise, construct the full snapshot (`effectiveCurrent` propagatable files + `currentTask`'s non-propagatable/test files from author DB/cache/disk) and call:
   ```ts
   storage.saveSnapshot(
     currentRef,
     fullCurrentSnapshot,
     parentRefOf(currentTask), // stage_(i-1) if i > 1 else null
     `Save changes before navigating from '${currentTask.name}' to '${targetTask.name}'`
   );
   ```
   *(Deduplicated automatically if `snapshotHash` matches `currentRef`'s existing tip!)*

##### Branch 1: Forward Propagation into Previously Visited Stage (`needsMerge == true`)
Triggered when `delta === +1`, `propagateFilesOnNavigation === true`, `storage.hasRef(targetRef) === true`, and `!storage.isRefAncestor(currentRef, targetRef)` (meaning the learner went back to an earlier stage, modified code there, and is now moving forward into a stage that already has its own commit history).

1. **Chained Keep Shortcut**: If `propagationActive === false` (user already chose **Keep** earlier in the same multi-stage forward jump), immediately **Auto-Keep** without re-prompting: save merge commit `[targetRef, currentRef]` with `targetPropagatableFiles` and diff `current → target`.
2. **Promote Newly-Propagatable Files**: Compute `promotedFiles` = files that were non-propagatable/hidden-non-test in `currentTask` and became propagatable in `targetTask` (always added from target template).
3. **Determine Learner Modifications**:
   - `currentHasLearnerChanges`: whether `currentPropagatableFiles` differs from `currentTask`'s authoritative original template (checked via `learnerModified` metadata or exact comparison against `.author_contents_storage_db` template manifest, with fallback to parent snapshot comparison).
   - `targetHasLearnerChanges`: same check for `targetPropagatableFiles` against `targetTask`'s authoritative original template.
4. **2×2 Conflict & Auto-Resolution Matrix**:

| `currentHasLearnerChanges` | `targetHasLearnerChanges` | Extra Condition | Resolution | Merge Commit Snapshot | Commit Message |
| :---: | :---: | :--- | :--- | :--- | :--- |
| `true` | `false` | — | **Auto-Replace** | `currentPropagatable` + `targetNonPropagatable` | `Merge from '<cur>': Auto-replace learner changes` |
| `false` | `true` | — | **Auto-Keep** | `targetPropagatable` + `targetNonPropagatable` | `Merge from '<cur>': Auto-keep target learner changes` |
| `false` | `false` | — | **Auto-Replace** | `currentPropagatable` + `targetNonPropagatable` | `Merge from '<cur>': Auto-replace author updates` |
| `true` | `true` | `targetPropagatable` is empty | **Auto-Replace** | `currentPropagatable` + `targetNonPropagatable` | `Merge from '<cur>': Auto-replace (target had no user files)` |
| `true` | `true` | `currentPropagatable == targetPropagatable` | **No-Op (Identical)** | *(no merge commit needed; refresh tests + promoted files)* | *(none)* |
| `true` | `true` | `currentPropagatable != targetPropagatable` | **CONFLICT → Prompt User** (`KEEP` vs `REPLACE`; headless default = `KEEP`) | See below | See below |

5. **User Conflict Resolution Outcomes (`PropagationConflictDialog`)**:
   - **`KEEP` ("Keep Target Stage Changes")**:
     - Set `propagationActive = false`.
     - `saveMergeSnapshot(targetRef, targetPropagatable ∪ targetNonPropagatable, [targetRef, currentRef], "Merge from '<cur>': Keep target changes")`.
     - Disk changes: `calculateChanges(currentPropagatable, targetPropagatable)` (restores target stage's files to disk).
   - **`REPLACE` ("Replace with Propagated Changes")**:
     - Set `propagationActive = true`.
     - `saveMergeSnapshot(targetRef, currentPropagatable ∪ promotedFiles ∪ targetNonPropagatable, [targetRef, currentRef], "Merge from '<cur>': Replace with propagated changes")`.
     - Disk & YAML changes (`calculateCurrentTaskChanges`):
       - Files in `currentPropagatable \ targetPropagatable`: emit `PropagateLearnerCreatedTaskFile` (registers `learner_created: true` in target `task-info.yaml`; leaves file on disk).
       - Files in `targetPropagatable \ currentPropagatable`: emit `RemoveTaskFile` (removes stale target-only file from target `task-info.yaml` and disk).
       - Files in `currentPropagatable ∩ targetPropagatable`: left untouched on disk (current stage's code stays active!).
       - `promotedFiles`: emit `AddFile`.
     - *(Enhancement for Hyperskill Anywhere UI)*: Before choosing `KEEP` or `REPLACE`, display an interactive file-by-file diff preview of `currentPropagatable` vs `targetPropagatable` (and optionally offer a per-file 3-way/cherry-pick merge mode that still writes a standard `[targetRef, currentRef]` merge commit!).

> **Merge Commit Parent Order Invariant**:
> Merge commits in `storage_v3` ALWAYS place **`targetRef`'s prior commit at `parentHashes[0]`** and **`currentRef`'s commit at `parentHashes[1]`** (`parentRefs = [targetRef, currentRef]`). Because `currentRef` is now an ancestor of `targetRef`, subsequent forward hops after returning will satisfy `isAncestor(currentRef, targetRef) === true` and avoid false re-conflicts unless `currentRef` is edited again.

##### Branch 2: First Visit to Next Stage (`!targetHasStorage && delta > 0 && propagateFilesOnNavigation`)
Implemented in `calculateFirstVisitChanges()`:
1. For each `(path, entry)` in `currentPropagatable`:
   - If `path` is NOT in `targetTemplatePropagatable` → emit `PropagateLearnerCreatedTaskFile(path, entry.content)` (carries learner-created files forward and registers `learner_created: true` in target `task-info.yaml`).
   - If `path` IS in `targetTemplatePropagatable` → keep learner's existing file on disk untouched (do NOT overwrite with stage `N+1` starter template!).
2. For each `(path, templateEntry)` in `targetTemplatePropagatable` NOT in `currentPropagatable`:
   - If `path` was non-propagatable in `currentTask` → emit `AddFile(path, templateEntry.content)` (newly unlocked editable file).
   - Else if `path` was in `currentTask`'s original author template (meaning the learner intentionally deleted or renamed it!) → emit `RemoveTaskFile(path)`.
   - Else if `learnerDiverged` (`currentPropagatable.keys !== originalCurrentTemplate.keys`, e.g., learner restructured packages/classes) → emit `RemoveTaskFile(path)` *(only if `path` is a conflicting duplicate starter; see Fix A safety notes below)*.
   - Else → emit `AddFile(path, templateEntry.content)` (brand-new starter file introduced by author in stage `N+1`).
3. After applying changes and recreating `targetNonPropagatable` (stage `N+1` tests), save the initial snapshot for `targetRef`:
   ```ts
   storage.saveSnapshot(
     targetRef,
     finalTargetSnapshot,
     currentRef, // parentRef = previous stage!
     `Navigate to '${targetTask.name}'`
   );
   ```

##### Branch 3: Backward Navigation, Already-Merged Ancestor, or Non-Propagating Lesson
Triggered when `delta < 0`, OR `isAncestor(currentRef, targetRef) === true`, OR `!propagateFilesOnNavigation`:
1. Reset `propagationActive = null`.
2. Compute exact diff `calculateChanges(effectiveCurrentPropagatable, targetPropagatable)`:
   - In `target \ current` → `AddFile` (and ensure `learner_created: true` in `targetTask.taskFiles` if not an author template file!).
   - In `current \ target` → `RemoveFile`.
   - In `current ∩ target` with differing content → `ChangeFile`.
3. Recreate `targetNonPropagatable` (tests for target stage), delete stale `currentNonPropagatable \ targetNonPropagatable \ targetPropagatable`, clean empty parent directories.
4. If `delta > 0` and `!targetHasStorage`, save initial snapshot for `targetRef`.
5. Update `HEAD` to `targetRef`.

---

### 3.3 Auto-Save Commits, Course Updates & Commit Message Catalog

#### Auto-Save Trigger (`saveCurrentTaskSnapshot`)
- Triggered on editor save (debounced, e.g. 500ms–2s in Hyperskill Anywhere, or on Save All / before Check / before window close) while `!isNavigating && isStorageSynced`.
- Reads current propagatable disk files, compares against `storage.getSnapshot(currentRef)` propagatable entries; if any file was added, modified, or deleted, builds full snapshot (disk propagatable + active stage tests) and calls `saveSnapshot(currentRef, fullSnapshot, parentRef, "Auto-save changes for '<taskName>'")`.
- Because `saveSnapshot` deduplicates identical `snapshotHash`, redundant triggers are zero-cost no-ops.

#### Author Template Updates (`FrameworkTaskUpdateInfo` & `updateUserChanges`)
When the remote Hyperskill project updates stage templates:
- `FrameworkTaskUpdateInfo` carries updated `TaskFile` entries and `taskDescription`.
- For the active stage, `updateUserChanges()` computes diff between old author template and learner's current code, preserves learner edits (setting `learnerModified: true` metadata on modified entries), updates untouched template files and tests, and saves a commit (`"Update task '<taskName>'"`).

#### Complete IntelliJ Commit Message Catalog

| Operation | Exact Commit Message Template |
| :--- | :--- |
| Pre-navigation save | `Save changes before navigating from '${currentTask.name}' to '${targetTask.name}'` |
| Forward navigation (no merge) | `Navigate to '${targetTask.name}'` |
| Auto-save on document save | `Auto-save changes for '${task.name}'` |
| Merge: Auto-replace learner changes | `Merge from '${currentTask.name}': Auto-replace learner changes` |
| Merge: Auto-keep target learner changes | `Merge from '${currentTask.name}': Auto-keep target learner changes` |
| Merge: Auto-replace author updates | `Merge from '${currentTask.name}': Auto-replace author updates` |
| Merge: Auto-replace (empty target) | `Merge from '${currentTask.name}': Auto-replace (target had no user files)` |
| Merge: User chose Keep | `Merge from '${currentTask.name}': Keep target changes` |
| Merge: User chose Replace | `Merge from '${currentTask.name}': Replace with propagated changes` |
| Course update | `Update task '${task.name}'` |
| **Hyperskill Anywhere Restore (New)** | `Restore from ${shortHash}: ${scope}` *(fully compatible UTF-8 commit message)* |

---

## 4. Bugs in `HyperskillAcademy 2026.23-2026.2` That Hyperskill Anywhere MUST Fix

All three defects below were verified directly from decompiled bytecode in `hs-core.jar` (`HyperskillAcademy 2026.23-2026.2`) and reproduced against a real data-loss incident in a live project.

---

### 4.1 Bug A — Silent Deletion of Learner-Created Files (`FrameworkLessonManagerImpl.withoutDeletedTemplateFiles`)

#### Verified Root Cause (`hs-core.jar`, `FrameworkLessonManagerImpl.java`, lines 526, 1680, 1683–1739)

IntelliJ filters both disk state (line 1680 inside `getAllFilesFromTaskDir`) and loaded storage snapshots (line 526 inside `applyTargetTaskChangesImpl`) through `withoutDeletedTemplateFiles(map, task)`:

```kotlin
// Decompiled buggy logic in HyperskillAcademy 2026.23-2026.2:
val deletedTemplateFiles = map.keys - task.taskFiles.keys
// For each path in deletedTemplateFiles:
val keep = when {
    storedSnapshot[path]?.hasLearnerModification == true -> true    // FLAW 1
    originalTemplateFiles?.get(path) != null ->
        originalTemplateFiles[path] != text
    path in storedSnapshot ->
        storedSnapshot[path]?.content != text                       // FLAW 2
    else -> true
}
```

**Why this catastrophically wipes learner code:**
1. **Fatal Flaw 1**: Neither `buildFullSnapshotState()` nor `resolveFileEntryMetadata()` EVER writes `learnerModified: true` into Blob metadata during normal edits, auto-saves, or stage navigation! (`withLearnerModification()` is ONLY called in `updateUserChanges()` during remote course updates.) Thus `hasLearnerModification` is ALWAYS `false`.
2. **Fatal Flaw 2**: Suppose a learner creates `Board.java`, `Ship.java`, etc. on Stage 5, or switches back to Stage 1–4 where `task-info.yaml` only lists `Main.java` and `Tests.java` (or a sync left `task.taskFiles` without those learner-created entries). Now `Board.java ∈ map.keys - task.taskFiles.keys`.
   - `hasLearnerModification` is `false`.
   - `originalTemplateFiles["src/battleship/Board.java"]` is `null` (it was never an author template!).
   - Execution falls into `path in storedSnapshot → storedSnapshot[path].content != text`.
   - Because `map` WAS JUST LOADED FROM `storedSnapshot` (line 526) OR matches the last auto-save snapshot (line 1680), **`storedSnapshot[path].content == text` is ALWAYS `true`**, so `!=` evaluates to **`false`**!
   - `withoutDeletedTemplateFiles` silently strips **every single learner-created file** from `targetState` / `currentDiskState`.
   - `calculateChanges` sees those files missing from `targetState`, emits `RemoveFile(...)`, and **permanently deletes all learner-created files from disk** (leaving only `Main.java`)!

#### Required Safe, Lossless Specification for Hyperskill Anywhere

Hyperskill Anywhere MUST **completely remove** the `withoutDeletedTemplateFiles` heuristic and enforce the **Lossless File Preservation Invariant**:

> **Invariant**: A file on disk or in a `storage_v3` snapshot is **NEVER** silently dropped because it is absent from `task.taskFiles` (`task-info.yaml`) or because its content matches a previous snapshot.

**Exact Replacement Rules:**
1. **Authoritative Template Manifest**: Maintain the exact set of original author template files per stage (`authorTemplates: Map<string, string>`), sourced strictly from `.idea/.author_contents_storage_db` (or the Hyperskill Steps API when offline DB is unavailable) — NEVER inferred from `map.keys - task.taskFiles.keys`.
2. **Self-Healing `task-info.yaml` Sync**: Whenever any non-test, non-excluded file exists in `<lesson>/task/` or in a loaded `storage_v3` snapshot and is absent from `task.taskFiles`:
   - Treat it unconditionally as a **valid learner-created propagatable file**.
   - Automatically register `{ name: path, visible: true, learner_created: true }` in `task.taskFiles` and persist `task-info.yaml`.
3. **Only Legal Case to Auto-Remove a Removed Author Template**: During an explicit **remote course update** (and NEVER during normal stage navigation), a file `p` may be removed ONLY if **all three** conditions hold:
   - `p` existed in `previousAuthorTemplates[stage]` (with `learner_created: false`), AND
   - `p` is absent from `newAuthorTemplates[stage]` (explicitly deleted by the course author), AND
   - `diskBytes(p)` are byte-for-byte identical to `previousAuthorTemplates[stage][p]` (zero learner edits).
4. **Explicit Deletion Only**: During stage switches, a learner-created file is removed from `task/` ONLY when:
   - Switching to another stage whose verified snapshot legitimately did not contain that file (and the file remains safely preserved in the originating stage's `storage_v3` commit!), OR
   - The user explicitly chose **Keep** or **Replace** in a conflict dialog with a clear preview listing every file that will be added/removed/modified.
5. **Pre-Write Safety Net**: Before any destructive file deletion during stage switching, verify the originating stage's current disk state has been committed and flushed to `storage_v3` (and verify the commit hash is readable).

---

### 4.2 Bug B — Blind History Diff & Broken Apply-Code (`HistoryLinkHandler.showDiff` & `ApplyCodeAction`)

#### Verified Root Cause (`hs-core.jar`, `HistoryLinkHandler.java` lines 79–176 & `ApplyCodeAction.java` lines 99–106)

```kotlin
// Decompiled buggy logic in HistoryLinkHandler.showDiff:
val taskFiles = task.taskFiles.values.filter { it.isVisible && !it.isTestFile }
val requests = taskFiles.mapNotNull { taskFile ->
    val virtualFile = taskFile.getVirtualFile(project) ?: return@mapNotNull null // BUG B1: drops deleted files!
    val snapshotEntry = snapshot[taskFile.name] ?: return@mapNotNull null        // BUG B2: drops newly added files!
    createDiffRequest(virtualFile, snapshotEntry)
}
// BUG B3: Never iterates `snapshot.keys` at all!
// BUG B4: If all surviving files (e.g. only Main.java) are unchanged, shows "Contents are identical"
//         even though 9 learner files exist in the snapshot and are missing from disk!
// BUG B5 (lines 152-171): `filePaths` is built from `taskFiles.mapNotNull { it.getVirtualFile()?.path }`
//         WITHOUT filtering by `snapshot[name] != null`, causing `filePaths.size != requests.size`
//         and index misalignment / silent ApplyCodeAction failure!
```

Additionally, `ApplyCodeAction.readLocalDocuments` throws `IllegalStateException("Check failed.")` if any file does not already exist on disk — making it completely impossible to restore a deleted file from the History Diff UI!

#### Required Full Snapshot Union Diff & One-Click Restore Specification

##### 1. Union Diff Computation

Given active stage `task`, current workspace directory `<lesson>/task/`, and target historical `commitHash` (with `snapshot = storage.getSnapshotByHash(commit.snapshotHash)`):

```ts
export type DiffFileStatus = 'ADDED' | 'DELETED' | 'MODIFIED' | 'UNCHANGED';

export interface SnapshotDiffItem {
  path: string;                 // Task-relative `/` path
  status: DiffFileStatus;
  isTestOrHidden: boolean;      // True if non-propagatable test/hidden file
  isBinary: boolean;
  diskContent: string | null;   // Current workspace content (null if DELETED from disk)
  snapshotContent: string | null; // Historical commit content (null if ADDED after commit)
  snapshotMetadata: Record<string, boolean | string | number> | null;
}
```

Algorithm:
1. Collect `diskMap`: all non-excluded files currently under `<lesson>/task/`.
2. Collect `snapshotMap`: all entries in `snapshot`.
3. Compute the **complete union** of keys: `allPaths = sorted(diskMap.keys ∪ snapshotMap.keys)`.
4. Partition by `isTestOrHidden = isTestFilePath(path, testDirs) || snapshotMap.get(path)?.metadata.visible === false || task.taskFiles[path]?.visible === false`.
   - By default show all learner/propagatable files (`!isTestOrHidden`), with a UI toggle **"Include test & hidden files"** to inspect everything.
5. Classify every path in `allPaths`:
   - `disk !== null && snap === null` → **`ADDED`** (exists in workspace now, absent in historical commit; diff `""` vs `disk`).
   - `disk === null && snap !== null` → **`DELETED`** (exists in historical commit, missing from workspace; diff `snap` vs `""`).
   - `disk !== null && snap !== null && disk !== snap` → **`MODIFIED`** (diff `snap` vs `disk`).
   - `disk !== null && snap !== null && disk === snap` → **`UNCHANGED`**.
6. Display a summary header (`+A added, ~M modified, -D deleted, =U unchanged`). **NEVER** report "Contents are identical" unless `A === 0 && M === 0 && D === 0`!

##### 2. One-Click Restore Actions (Single File & Full Snapshot)

Hyperskill Anywhere MUST provide two non-destructive, atomic restore operations:

- **Action 1 — Restore Single File (`restoreFileFromCommit(commitHash, path)`)**:
  1. Ensure current workspace state is auto-saved to `currentRef` first (pre-restore safety checkpoint).
  2. Read `entry = snapshot.get(path)`.
  3. Create any missing parent directories under `<lesson>/task/` and write `entry.content` (Base64-decoded if binary, UTF-8 if text).
  4. Update active stage's `task-info.yaml`: if `path` is not present in `task.taskFiles`, add `{ name: path, visible: entry.metadata.visible ?? true, learner_created: !isAuthorTemplate(task, path) }` and write YAML.
  5. Save a new non-destructive commit on `currentRef`:
     `message = "Restore from ${commitHash.slice(0, 7)}: ${path}"`.

- **Action 2 — Restore Full Snapshot (`restoreSnapshotFromCommit(commitHash, options)`)**:
  - Options: `{ removeFilesNotInSnapshot: boolean }` (default `false` — "Restore & keep extra workspace files", with an explicit opt-in checkbox "Exact snapshot restore (delete files not in this commit)" showing the exact list of files to be deleted before confirming!).
  1. Auto-save current workspace to `currentRef` first so the restore itself is 100% undoable.
  2. For every propagatable `(path, entry)` in `snapshot`: write file to `<lesson>/task/` (creating parent dirs as needed) and ensure it is registered in `task-info.yaml` (`learner_created: !isAuthorTemplate(task, path)`).
  3. If `options.removeFilesNotInSnapshot === true`: delete propagatable files in `diskMap \ snapshotMap` (cleaning empty parent dirs) and remove their learner-created entries from `task-info.yaml`.
  4. Leave current stage's non-propagatable test files untouched (unless user explicitly restores from the same stage and checks "Restore test files").
  5. Write updated `task-info.yaml` and create a new commit on `currentRef`:
     `message = "Restore from ${commitHash.slice(0, 7)}: full snapshot"`.

---

### 4.3 Bug C — Truncated History Graph (`HistoryTab.collectCommitsForRef`)

#### Verified Root Cause (`hs-core.jar`, `HistoryTab.java`, lines 116–174)

```kotlin
// Decompiled buggy logic in HistoryTab.collectCommitsForRef:
fun traverse(commitHash: String, depth: Int) {
    if (commitHash in visited || depth > 20) return   // BUG C1: Hardcoded depth cutoff = 20!
    visited.add(commitHash)
    val commit = storage.getCommit(commitHash)
    commits.add(CommitInfo(commitHash, commit))
    for (parentHash in commit.parentHashes) {
        traverse(parentHash, depth + 1)               // BUG C2: Recursive DFS with shared `visited`!
    }
}
```

**Why this breaks history recovery:**
1. **Hard 20-Commit Ceiling**: Active Hyperskill projects rapidly accumulate hundreds of auto-save and navigation commits (our verified live project had **743 commits**). Once 21+ auto-saves occur, the pre-loss commit becomes completely invisible in IntelliJ's History tab!
2. **DFS Pruning Distortion**: Walking `parentHashes` via naive DFS with a shared `visited` set can reach a shared ancestor via a deep path (`depth = 20`) before a shorter merge-parent branch visits it, or truncate one side of a merge diamond unevenly.

#### Required Paginated / Full DAG History Specification

Replace recursive depth-limited DFS with an **unbounded chronological priority-queue DAG walker** (identical in spirit to `git log --date-order`):

```ts
export interface HistoryCommitNode {
  hash: string;
  shortHash: string;          // hash.slice(0, 7)
  snapshotHash: string;
  parentHashes: string[];
  timestampMs: number;
  message: string;
  refs: string[];             // All ref names pointing directly to this commit (e.g. ["stage_2286"])
  isHead: boolean;
  isMerge: boolean;           // parentHashes.length > 1
  fileCount?: number;         // Optional lazy/cached snapshot size
}

export interface HistoryPageRequest {
  refFilter?: string | 'ALL'; // Specific stage ref (e.g. "stage_2286") or 'ALL' refs
  cursor?: string;            // Opaque pagination cursor (e.g. last returned commit hash + queue state or offset)
  pageSize?: number;          // Default: 50, max: 200
  searchQuery?: string;       // Substring match against message, commit hash prefix, or (optional) file paths in snapshot
}

export interface HistoryPageResponse {
  items: HistoryCommitNode[];
  nextCursor: string | null;
  totalLoaded: number;
  hasMore: boolean;
}
```

**Traversal Algorithm (No Depth Cap!):**
1. **Seed Frontier**:
   - If `refFilter === 'ALL'`: push `resolveRef(r)` for every `r` in `getAllRefNames()` into a **max-heap ordered by `commit.timestampMs` descending** (tie-breaker: `hash` lexicographical).
   - If `refFilter` is a specific ref (e.g. `stage_2286`): push `resolveRef(refFilter)`.
2. **Pop & Expand**:
   - Maintain `emitted = new Set<string>()` and `queued = new Set<string>()`.
   - Pop highest-timestamp commit `c` from max-heap; if already in `emitted`, skip.
   - Add `c` to `emitted`; enqueue each `parentHash` in `c.parentHashes` not yet in `queued` (catching missing/corrupt parent objects gracefully so one broken object never aborts history browsing).
   - If `searchQuery` is provided, filter against `c.message`, `c.hash`, or `snapshot.keys()` before adding to page output.
   - Stop once `page.length === pageSize` (or heap is empty) and return `nextCursor` so the UI supports infinite scroll / "Load More" all the way back to the root commit (depth `∞`).
3. **Graph Visualization Support**:
   - Because each `HistoryCommitNode` exposes `parentHashes`, `refs`, `isHead`, and `isMerge`, the UI can render commit lanes/merge edges cleanly, highlight merge commits (`Merge from ...`), jump directly to any stage ref tip, and open the full Union Diff (Section 4.2) on any commit at any depth.

---

## 5. `storage_v3` Bidirectional Round-Trip Verification Checklist

Before declaring the Hyperskill Anywhere storage engine production-ready, automated tests MUST pass every item below:

### 5.1 Primitive Encoding Tests
- [ ] **VarInt/VarLong boundaries**: Round-trip `0`, `1`, `191`, `192`, `193`, `255`, `1000`, `16383`, `104857600`, `1796716024351n`, and `BigInt(Date.now())`; assert exact byte arrays match Section 1.2 vectors (explicitly confirming 6-bit recursive encoding, NOT 6+7-bit `DataInputOutputUtilRt` and NOT LEB128).
- [ ] **Modified UTF-8 edge cases**: Round-trip ASCII, embedded NUL (`"\u0000"` → `0xC0 0x80`), 2-byte BMP (`"é"`, `"Ж"`), 3-byte BMP (`"中"`, `"€"`), and 4-byte supplementary emoji (`"🚢"` → 6-byte CESU-8 surrogate pair `ED A0 BD ED BA A2`); assert length > 65,535 bytes throws `RangeError`.
- [ ] **Zlib framing**: Confirm written object files start with RFC 1950 zlib header (`0x78 0x9C` at level 6) and reader seamlessly falls back to raw uncompressed bytes if given an uncompressed test fixture.

### 5.2 Object Serialization & Hashing Tests
- [ ] **Blob `preferredHash` exact match**: Reproduce Vectors 1 & 2 byte-for-byte, confirming:
  - Metadata keys are sorted lexicographically ONLY for hash calculation, joined with `", "`, with NO separator after `content`.
  - Raw content bytes use standard UTF-8 (NOT Modified UTF-8) and `writeVarInt` length prefix (NOT 2-byte `writeUTF`).
  - Metadata tag `3` is emitted ONLY for safe integers (`Long`-parseable by IntelliJ); floats/other types emit tag `2`.
  - Binary files store RFC 4648 Base64 without line breaks.
- [ ] **Snapshot & Commit exact match**: Reproduce Vectors 3 & 4 byte-for-byte, confirming SHA-256 covers the leading type byte (`0x02` / `0x03`) + full uncompressed payload.
- [ ] **Commit message EOF fallback**: Confirm reader handles commits serialized without a trailing `message` UTF field by defaulting `message = ""`.
- [ ] **Hash collision suffixing**: Force a mock collision on an existing object path with differing bytes and verify `_1`, `_2` suffix generation and `objects/<prefix>/<hash>_1` lookup.
- [ ] **Snapshot deduplication**: Call `saveSnapshot` twice with identical `FileEntry` maps → second call returns `false` and creates no new commit; call `saveMergeSnapshot` with identical map → creates new merge commit with 2 parents `[targetRefCommit, currentRefCommit]`.

### 5.3 Live IntelliJ Interoperability Tests (Read-Only Fixture + Sandboxed Copy)
- [ ] **IntelliJ → TypeScript (Read & Re-encode)**: Copy a real IntelliJ `.idea/frameworkLessonHistory/storage_v3/` into a temporary test sandbox; parse **100% of refs, `HEAD`, commits, snapshots, and blobs**; re-serialize every object and assert **0 hash mismatches and 0 uncompressed byte-for-byte mismatches**.
- [ ] **TypeScript → IntelliJ (Write & Inspect)**: Using TypeScript `StorageV3`, perform:
  1. Initial stage snapshot + `HEAD` write.
  2. Auto-save commit with a newly created learner file + a binary file (Base64).
  3. Forward stage switch (First Visit) + Backward switch + Edit + Forward switch (Conflict Merge commit with 2 parents).
  4. Restore commit (`"Restore from <shortHash>"`).
  - Verify with the real `hs-framework-storage.jar` (`FileBasedFrameworkStorage` invoked via JVM harness or IntelliJ IDEA open) that `getVersion() == 3`, `getHead()`, `getAllRefs()`, `getCommit()`, `getSnapshot()`, and `isAncestor()` all succeed with zero exceptions and identical contents/metadata.

### 5.4 Regression Tests for Bugs A, B, and C
- [ ] **Bug A Regression (Zero Silent Data Loss)**: Create 9 learner files not listed in Stage 1's `task-info.yaml`, save snapshot (with NO `learnerModified` metadata), switch Stage 5 → Stage 1 → Stage 5 → verify all 9 files survive intact in `storage_v3` AND on disk on Stage 5, AND `task-info.yaml` is self-healed with `learner_created: true`.
- [ ] **Bug B Regression (Union Diff & Deleted-File Restore)**: Delete 9 learner files from disk, open Union Diff against prior snapshot → verify diff reports `9 DELETED, 0 ADDED, 0 MODIFIED` (NOT `"Contents are identical"`), and single-file + full-snapshot restore recreate all 9 files on disk, update `task-info.yaml`, and append a non-destructive restore commit.
- [ ] **Bug C Regression (Unbounded History)**: Construct a synthetic DAG with 150+ commits including 10 merge commits → verify paginated history traversal reaches commit #1 (root) with zero dropped commits, accurate chronological ordering, and intact merge parent links.
