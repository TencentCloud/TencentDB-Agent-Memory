// Preloaded only into the disposable HTTP-test Core. Keep the real writes, but
// let the parent kill the process at a precise durability boundary via IPC.
const Store = process.env.TDAI_METADATA_MONGO_URI
  ? (await import('../../src/metadata/store/mongodb-adapter.ts')).MongoMetadataStore
  : (await import('../../src/metadata/store/sqlite-adapter.ts')).SqliteMetadataStore;

let pauseAt;
process.on('message', (point) => {
  pauseAt = point;
  process.send('armed');
});

async function pause(point) {
  if (pauseAt !== point) return;
  pauseAt = undefined;
  process.send(point);
  await new Promise(() => {}); // The parent sends SIGKILL, no graceful shutdown.
}

const { readNativeState, insertNativeState } = Store.prototype;
Store.prototype.readNativeState = async function (key) {
  const value = await readNativeState.call(this, key);
  if (value === null) await pause('before');
  return value;
};
Store.prototype.insertNativeState = async function (key, value) {
  const receipt = JSON.parse(value).fingerprint;
  if (receipt) await pause('written');
  const inserted = await insertNativeState.call(this, key, value);
  if (receipt && inserted) await pause('committed');
  return inserted;
};
