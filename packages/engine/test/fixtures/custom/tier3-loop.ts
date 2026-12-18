export default {
  id: "acme/loop",
  given: "$.info",
  check() { for (;;) {} },
};
