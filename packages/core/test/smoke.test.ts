import { expect, test } from "bun:test";
import { CORE_VERSION } from "../src/index.js";

test("@judge/core 骨架出口可用", () => {
  expect(CORE_VERSION).toBe("0.1.0");
});
