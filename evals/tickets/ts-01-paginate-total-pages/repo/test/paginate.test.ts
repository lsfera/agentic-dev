import { test } from "node:test";
import assert from "node:assert/strict";
import { paginate } from "../src/paginate.ts";

test("returns the requested page", () => {
  const p = paginate([1, 2, 3, 4, 5, 6], 2, 3);
  assert.deepEqual(p.items, [4, 5, 6]);
  assert.equal(p.page, 2);
  assert.equal(p.pageSize, 3);
});

test("an even split has exact totalPages", () => {
  assert.equal(paginate([1, 2, 3, 4, 5, 6], 1, 3).totalPages, 2);
});
