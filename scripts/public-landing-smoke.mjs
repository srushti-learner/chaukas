import assert from "node:assert/strict";
import { createPublicLanding } from "../src/publicLanding.ts";

for (const demoEnabled of [false, true]) {
  const server = await createPublicLanding("https://workspace.example", { demoEnabled });
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(base), html = await response.text();
    assert.equal(response.status, 200);
    assert.equal(response.headers.has("set-cookie"), false);
    assert.ok(response.headers.get("permissions-policy").includes("microphone=()"));
    assert.ok(response.headers.get("content-security-policy").includes("connect-src 'none'"));
    assert.ok(html.includes("Your plant, <em>connected by voice.</em>"));
    if (demoEnabled) {
      for (const role of ["worker", "engineer", "admin"]) {
        const page = await fetch(base + "/?preview=" + role);
        assert.equal(page.status, 200);
        assert.ok((await page.text()).includes('data-public-demo="true"'));
      }
      for (const path of ["/preview.js", "/interface.js", "/audio/playback-queue.js", "/fonts/inter-latin.woff2", "/fonts/dm-sans-latin.woff2"]) {
        assert.equal((await fetch(base + path)).status, 200);
      }
    }
    for (const path of ["/config", "/auth/login", "/ws", "/api/v1/plant/context", "/api/v1/knowledge/documents"]) {
      assert.equal((await fetch(base + path)).status, 404);
      assert.equal((await fetch(base + path, { method: "POST", body: "{}" })).status, 404);
    }
  } finally { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}
console.log("Public landing/demo smoke passed: anonymous intro, all role assets, no application APIs or microphone permission.");
