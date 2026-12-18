export default {
  id: "acme/crash",
  given: "$.paths[*]",
  check() { throw new Error("boom"); },
};
