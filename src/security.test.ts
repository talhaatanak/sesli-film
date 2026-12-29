import assert from "node:assert/strict";
import test from "node:test";
import { isPublicAddress, parseMediaUrl } from "./security.js";

test("blocks private and reserved IPv4 destinations", () => {
  for (const address of [
    "10.0.0.2",
    "127.0.0.1",
    "169.254.1.1",
    "172.20.0.1",
    "192.168.1.1",
    "198.19.0.1",
    "224.0.0.1",
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress("8.8.8.8"), true);
  assert.equal(isPublicAddress("192.0.0.9"), true);
  assert.equal(isPublicAddress("203.0.1.1"), true);
});

test("blocks private and documentation IPv6 destinations", () => {
  assert.equal(isPublicAddress("::1"), false);
  assert.equal(isPublicAddress("fc00::1"), false);
  assert.equal(isPublicAddress("fe80::1"), false);
  assert.equal(isPublicAddress("2001:db8::1"), false);
  assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
});

test("rejects non-HTTPS URLs, credentials, and IP literals", () => {
  assert.equal(parseMediaUrl("http://example.com/film.mp4"), null);
  assert.equal(parseMediaUrl("https://user:pass@example.com/film.mp4"), null);
  assert.equal(parseMediaUrl("https://127.0.0.1/film.mp4"), null);
  assert.equal(parseMediaUrl("https://www.youtube.com/watch?v=Gw03caVzQNc"), null);
  assert.equal(parseMediaUrl("https://youtu.be/Gw03caVzQNc"), null);
  assert.equal(parseMediaUrl("https://example.com/film.mp4")?.hostname, "example.com");
});
