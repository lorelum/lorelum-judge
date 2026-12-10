import { expect, test } from "bun:test";
import { verdictConcern } from "../src/reading-verdict-concern.js";

test("keeps the recorded operations, corpus size and limit on extrapolation together", () => {
  const cost =
    "每批 readSemanticIndexMetadata 全量校验、每 Practice 一次 reader 读取以及 hardSplit 的逐字符重估在更大语料上的成本未测量，现有 97 Practice/1232 views 的测量不能外推。";
  const benefit =
    "embedding 按端口上限分批、full/body 按估算 token 预算切分，修复了超过 Backend 输入上限和 CJK 提前撞上下文的问题";
  expect(verdictConcern(`${benefit}；但${cost}`)).toBe(cost);
});

test("qualified positive observations and borrowed opinions do not become concerns", () => {
  for (const reason of [
    "向量缓存隔离并复核编码；索引校验绑定；harness 不落正文。读取器的 root binding 依赖调用方复核，进度也未直接比对 snapshot identity，但 content-addressed 路径降低了实际风险。",
    "三套迁移的终态一致；中间表被替换，且作者提出的拆分仍是结构性维护成本，但未发现独立的功能缺陷。",
    "调用方不完全相同，不过未发现它会导致丢失。",
    "Result sizes vary, but the new limit prevents loading all rows into memory.",
    "现有用例均通过，但极端负载下可能会导致超时。",
    "Index publication is bounded, but if the caller scans every row, it could time out.",
    "旧数据需要兼容，但全量校验降低了写入损坏数据的风险。",
    "读取器按页返回，不过是否会全量扫描？",
  ])
    expect(verdictConcern(reason)).toBeUndefined();
});

test("retains an observed cost before its mitigation without a positive preamble", () => {
  const concern = "collectRows 把所有行读入内存，但分页上限限制了单次开销。";
  expect(
    verdictConcern(`写入分支有显式上限；读取分支有测试，${concern}另一路径复用既有契约。`),
  ).toBe(concern);
  const qualified = "当页数超过上限时，逐页复制会导致内存耗尽，不过分页限制了常见输入的大小。";
  expect(verdictConcern(`接口协议未变。${qualified}`)).toBe(qualified);
});

test("a separate sentence limiting the measurement is not lost or extended into unrelated prose", () => {
  const concern = "The reader scans every row. Production frequency is unknown.";
  expect(verdictConcern(`Writes are bounded. However, ${concern} Types agree.`)).toBe(concern);
});
