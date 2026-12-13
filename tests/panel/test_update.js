// Testa o aviso de versão nova do painel com um servidor local no lugar do GitHub.
// Uso: node tests/panel/test_update.js
const assert = require("assert");
const fs = require("fs");
const http = require("http");
const path = require("path");
const Engine = require("../../premiere-panel/js/engine.js");

const root = path.join(__dirname, "..", "..");
const manifest = fs.readFileSync(path.join(root, "premiere-panel/CSXS/manifest.xml"), "utf8");
assert(manifest.includes(`ExtensionBundleVersion="${Engine.VERSION}"`), "versão do painel = manifest");
const pyver = fs.readFileSync(path.join(root, "megasinc/__init__.py"), "utf8").match(/__version__ = "([^"]+)"/)[1];
assert.strictEqual(Engine.VERSION, pyver, "versão do painel = versão do app");

assert.strictEqual(Engine.compareVersions("1.10.0", "1.9.2"), 1);
assert.strictEqual(Engine.compareVersions("v1.7.0", "1.7"), 0);
assert.strictEqual(Engine.compareVersions("1.6.2", "1.7.0"), -1);

let status = 200;
const srv = http.createServer((req, res) => {
  assert(req.headers["user-agent"]);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ tag_name: "v9.1.0", html_url: "https://exemplo/v9.1.0", body: "notas" }));
}).listen(0, async () => {
  const url = `http://127.0.0.1:${srv.address().port}/latest`;
  try {
    let r = await Engine.checkUpdate("1.7.0", url);
    assert.deepStrictEqual([r.latest, r.newer, r.url], ["9.1.0", true, "https://exemplo/v9.1.0"]);
    r = await Engine.checkUpdate("9.1.0", url);
    assert.strictEqual(r.newer, false);
    status = 403;
    await Engine.checkUpdate("1.7.0", url).then(() => { throw new Error("deveria falhar"); },
                                                (e) => assert(/403/.test(e.message)));
    console.log("ok: aviso de versão nova");
  } catch (e) { console.error("FALHOU:", e); process.exitCode = 1; }
  srv.close();
});
