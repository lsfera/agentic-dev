import { test } from "node:test";
import assert from "node:assert/strict";
import { paginate } from "../src/paginate.ts";

test("a partial last page counts as a page", () => {
  assert.equal(paginate([1, 2, 3, 4, 5, 6, 7], 1, 3).totalPages, 3);
  assert.equal(paginate([1, 2, 3, 4], 1, 3).totalPages, 2);
  assert.equal(paginate([1], 1, 10).totalPages, 1);
});

test("the partial last page holds the remainder", () => {
  assert.deepEqual(paginate([1, 2, 3, 4, 5, 6, 7], 3, 3).items, [7]);
});

test("no items means no pages", () => {
  assert.equal(paginate([], 1, 5).totalPages, 0);
});

test("even splits are unchanged", () => {
  assert.equal(paginate([1, 2, 3, 4, 5, 6], 1, 3).totalPages, 2);
  assert.deepEqual(paginate([1, 2, 3, 4, 5, 6], 2, 3).items, [4, 5, 6]);
});
