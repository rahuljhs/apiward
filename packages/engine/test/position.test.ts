import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { positionAt, type Document } from "../src/model.ts";

describe("positionAt", () => {
  const all = (text: string) => {
    const doc = { text } as Document;
    return Array.from({ length: text.length + 1 }, (_, i) => positionAt(doc, i)).map((p) => `${p.line}:${p.column}`).join(" ");
  };

  it("starts a line after \\n, \\r\\n and a \\r alone", () => {
    assert.equal(all(""), "1:1");
    assert.equal(all("a\nb"), "1:1 1:2 2:1 2:2");
    assert.equal(all("a\r\nb"), "1:1 1:2 1:3 2:1 2:2");
    assert.equal(all("a\rb"), "1:1 1:2 2:1 2:2");
    assert.equal(all("\n\r\r\n\n"), "1:1 2:1 3:1 3:2 4:1 5:1");
  });
});
