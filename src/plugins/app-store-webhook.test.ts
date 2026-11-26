import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appStoreDecision, verifyStoreJws } from "./app-store-webhook.ts";

test("a subscribed App Store notification confirms the purchase", () => {
  assert.deepEqual(appStoreDecision("SUBSCRIBED", "INITIAL_BUY"), { kind: "signal", signal: "recovered" });
  assert.deepEqual(appStoreDecision("OFFER_REDEEMED", "RESUBSCRIBE"), { kind: "signal", signal: "recovered" });
  assert.deepEqual(appStoreDecision("ONE_TIME_CHARGE", ""), { kind: "signal", signal: "recovered" });
  assert.equal(appStoreDecision("TEST", ""), null);
});

test("an App Store notification verifies Apple's three-certificate chain", () => {
  const chain = appleChain(true);
  const plain = appleChain(false);
  try {
    const payload = verifyStoreJws(appleNotification(chain, { notificationType: "SUBSCRIBED" }), chain.root);
    assert.equal(payload.notificationType, "SUBSCRIBED");
    assert.throws(
      () => verifyStoreJws(appleNotification(plain, { notificationType: "SUBSCRIBED" }), plain.root),
      /signature/,
    );
    const short = appleNotification(chain, { notificationType: "SUBSCRIBED" });
    const [header, body, signature] = short.split(".");
    const decoded = JSON.parse(Buffer.from(header ?? "", "base64url").toString("utf8")) as { x5c: string[] };
    decoded.x5c = decoded.x5c.slice(0, 2);
    const shortened = Buffer.from(JSON.stringify(decoded)).toString("base64url");
    assert.throws(() => verifyStoreJws(`${shortened}.${body}.${signature}`, chain.root), /signature/);
  } finally {
    rmSync(chain.dir, { recursive: true, force: true });
    rmSync(plain.dir, { recursive: true, force: true });
  }
});

function appleChain(marked: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "rainman-apple-"));
  const run = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  run("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "root.key");
  run("req", "-x509", "-new", "-key", "root.key", "-days", "2", "-subj", "/CN=Test Root", "-addext", "basicConstraints=critical,CA:TRUE", "-out", "root.pem");
  run("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "mid.key");
  run("req", "-new", "-key", "mid.key", "-subj", "/CN=Test Intermediate", "-out", "mid.csr");
  const intermediate = marked
    ? "basicConstraints=critical,CA:TRUE\n1.2.840.113635.100.6.2.1=ASN1:NULL"
    : "basicConstraints=critical,CA:TRUE";
  run("x509", "-req", "-in", "mid.csr", "-CA", "root.pem", "-CAkey", "root.key", "-CAcreateserial", "-days", "2", "-extfile", writeExt(dir, "mid.ext", intermediate), "-out", "mid.pem");
  run("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "leaf.key");
  run("req", "-new", "-key", "leaf.key", "-subj", "/CN=Test Leaf", "-out", "leaf.csr");
  const leafArgs = ["x509", "-req", "-in", "leaf.csr", "-CA", "mid.pem", "-CAkey", "mid.key", "-CAcreateserial", "-days", "2"];
  if (marked) leafArgs.push("-extfile", writeExt(dir, "leaf.ext", "1.2.840.113635.100.6.11.1=ASN1:NULL"));
  run(...leafArgs, "-out", "leaf.pem");
  return {
    dir,
    root: readFileSync(join(dir, "root.pem"), "utf8"),
    leaf: readFileSync(join(dir, "leaf.key"), "utf8"),
    x5c: ["leaf.pem", "mid.pem", "root.pem"].map((name) => {
      run("x509", "-in", name, "-outform", "DER", "-out", `${name}.der`);
      return readFileSync(join(dir, `${name}.der`)).toString("base64");
    }),
  };
}

function writeExt(dir: string, name: string, contents: string) {
  const path = join(dir, name);
  writeFileSync(path, `${contents}\n`);
  return path;
}

function appleNotification(chain: { leaf: string; x5c: string[] }, payload: Record<string, unknown>) {
  const header = Buffer.from(JSON.stringify({ alg: "ES256", x5c: chain.x5c })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = sign("sha256", Buffer.from(`${header}.${body}`), { key: chain.leaf, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${header}.${body}.${signature}`;
}
