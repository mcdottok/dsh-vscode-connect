import { test } from "node:test";
import assert from "node:assert/strict";
import { PLUGIN_PAGES_BASELINE_VERSION, compareSemVer, supportsPluginPagesVersion } from "../src/dsh-semver.mjs";

test("plugin page versions use SemVer precedence, ignore build metadata, and reject malformed values", () => {
  assert.equal(PLUGIN_PAGES_BASELINE_VERSION, "0.3.0-rc.5");
  assert.ok(compareSemVer("0.4.0-rc.1", "0.3.0-rc.5") > 0);
  assert.ok(compareSemVer("0.3.0-rc.10", "0.3.0-rc.5") > 0);
  assert.equal(compareSemVer("0.4.0-rc.1+build.1", "0.4.0-rc.1+other"), 0);
  const ordered = ["0.3.0-rc.4", "0.3.0-rc.5", "0.3.0-rc.6", "0.3.0-rc.10", "0.3.0", "0.4.0-alpha", "0.4.0-alpha.1", "0.4.0-alpha.beta", "0.4.0-beta", "0.4.0-beta.2", "0.4.0-beta.11", "0.4.0-rc.1", "0.4.0", "0.4.1", "1.0.0"];
  for (let index = 1; index < ordered.length; index++) assert.ok(compareSemVer(ordered[index - 1], ordered[index]) < 0, ordered[index]);
  assert.ok(compareSemVer("0.4.0-rc.9007199254740993", "0.4.0-rc.9007199254740992") > 0);
  for (const invalid of ["", "unknown", "0.3", "v0.3.0", " 0.3.0", "0.3.0 ", "0.3.0-", "0.3.0-rc.01", "0.3.0+build..1", "0.3.0-rc_1", undefined, null, 1]) {
    assert.equal(compareSemVer(invalid, "0.3.0-rc.5"), undefined, String(invalid));
    assert.equal(supportsPluginPagesVersion(invalid), false, String(invalid));
  }
  for (const valid of ["0.3.0-rc.5", "0.3.0-rc.5+meta", "0.4.0-rc.1", "0.4.1", "1.0.0"]) assert.equal(supportsPluginPagesVersion(valid), true, valid);
  for (const older of ["0.3.0-rc.4", "0.3.0-beta.99", "0.2.9"]) assert.equal(supportsPluginPagesVersion(older), false, older);
});
