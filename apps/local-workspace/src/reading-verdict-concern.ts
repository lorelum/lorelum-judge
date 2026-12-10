// A conjunction records a contrast, not its direction. In a favorable verdict require
// a stated consequence or concrete scaling mechanism, not just the words “cost” or “risk”.
const contrast = /[；;，,。.]\s*(?:但是?|然而|不过|\b(?:but|however)\b)[，,]?\s*/gi;
const sentenceEnd = /[。！？!?]|\.(?=\s|$)/;
const boundary = /[；;。！？!?]|\.(?=\s|$)/g;
const fullSet =
  /(?:全量|全表)(?:扫描|遍历|校验|排序|复制|加载|读取)|(?:全部|所有|整个).{0,12}(?:读入|载入|放入)内存|(?:扫描|遍历|校验|排序|复制|加载|读入|读取).{0,8}(?:全量|全部|所有|整个|全表)|\b(?:scans?|reads?|loads?|copies|sorts?|validates?) (?:all|every|the (?:whole|entire))\b/i;
const repeatedWork =
  /(?:逐(?:行|项|条|字符|字节)|每(?:次|条|个|批|行|项|轮)).{0,32}(?:重复|重新|重估|扫描|遍历|排序|分配|复制)|\b(?:rescan\w*|recomput\w*|reallocat\w*)\b.{0,30}\b(?:each|every|per)\b/i;
const consequence =
  /(?:导致|造成|会|仍(?:然)?|无法).{0,16}(?:丢失|泄[露漏]|损坏|耗尽|失败|超时|阻塞|抛错|覆盖(?:旧|已有))|(?:开销|成本|耗时|内存占用|延迟).{0,12}(?:线性|增长|增加|上升|翻倍)|\b(?:drops?|loses?|corrupts?) (?:the |an? |valid |pending |committed )?\w+|\b(?:cost|latency|memory usage) (?:grows|increases|doubles)\b/i;
const qualifiedPositive =
  /未(?:曾|能)?(?:发现|看到|出现)|没有|不会|不再|无需|不必|避免|防止|修复|缓解|降低|通过(?:了)?(?:检查|校验)|\b(?:no|never|without|avoids?|prevents?|reduces?|mitigates?|fix(?:es|ed)?|(?:does|do|did) not)\b/i;
const conjecture = /可能|也许|或许|\b(?:might|may|could)\b/i;
const uncertainty =
  /尚不|不清楚|未(?:测量|验证|知)|无法(?:确定|外推)|不能外推|\b(?:unknown|unclear|unmeasured|not measured|cannot extrapolate)\b/i;

function adverse(clause: string) {
  if (
    /[？?]|是否|能否|\bwhether\b/i.test(clause) ||
    /^\s*(?:如果|假[如设]|if\b|suppos(?:e|ing)\b)/i.test(clause) ||
    qualifiedPositive.test(clause)
  )
    return false;
  // A prediction alone is not a finding; a measured operation before it is still a fact.
  const asserted = clause.split(conjecture, 1)[0]!;
  return fullSet.test(asserted) || repeatedWork.test(asserted) || consequence.test(asserted);
}

/** An original excerpt to promote from a favorable verdict, or no independent concern. */
export function verdictConcern(reason: string): string | undefined {
  for (const match of reason.matchAll(contrast)) {
    const rightStart = match.index + match[0].length;
    const tail = reason.slice(rightStart);
    const stop = sentenceEnd.exec(tail);
    let right = stop ? tail.slice(0, stop.index + stop[0].length) : tail;
    // Don't strand a following sentence that limits the observation's measured scope.
    if (stop) {
      const rest = tail.slice(right.length);
      const nextStop = sentenceEnd.exec(rest);
      const next = nextStop ? rest.slice(0, nextStop.index + nextStop[0].length) : rest;
      if (uncertainty.test(next)) right += next;
    }
    if (right.split(/[，,；;]/).some(adverse)) return right.trim();

    // The concern can instead precede a mitigating qualification. Start at the local
    // adverse statement, not at a recital of unrelated positive findings before it.
    const before = reason.slice(0, match.index);
    let start = 0;
    for (const end of before.matchAll(boundary)) start = end.index + end[0].length;
    const left = before.slice(start);
    let offset = 0;
    for (const clause of left.split(/[，,]/)) {
      if (adverse(clause)) {
        if (/(?:此前|过去|旧版|以前)|\b(?:previously|used to)\b/i.test(clause)) break;
        const premise = left.slice(0, offset);
        if (/^(?:当|若|如果|在|when\b|if\b|under\b)/i.test(premise.trim())) offset = 0;
        return reason.slice(start + offset, rightStart + right.length).trim();
      }
      offset += clause.length + 1;
    }
  }
  return undefined;
}
