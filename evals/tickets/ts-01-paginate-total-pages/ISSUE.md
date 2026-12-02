# paginate() reports the wrong totalPages for a partial last page

`paginate(items, page, pageSize)` returns `totalPages`, but it is wrong when the items do
not divide evenly into pages.

```ts
paginate([1, 2, 3, 4, 5, 6, 7], 1, 3).totalPages; // 2, should be 3 (3 + 3 + 1)
```

A partial last page still counts as a page. With no items there are 0 pages. Nothing else
about `paginate` should change.
