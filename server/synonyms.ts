/**
 * 任务名的「同一件事」归一。
 *
 * 两个来源：
 * 1. 内置表：人工挑出来的常见说法（土豆/马铃薯、快递/包裹…）。冷启动就有用，但不可能穷尽。
 * 2. 学到的表：智能体在对话里确认过、并调用 learn_synonym 记下来的词对，存在 data/synonyms.json。
 *
 * 归一化时先把口头语、句末完成说法、语气词和空格去掉，再把两种叫法映射到同一个词，
 * 这样「买马铃薯」和「买土豆」在比较前就变成同一个字符串。
 */

/** 每组第一个词是规范写法，其余是它的常见别称。 */
const synonymGroups: string[][] = [
  ["土豆", "马铃薯", "洋芋", "土豆儿"],
  ["番茄", "西红柿", "洋柿子"],
  ["快递", "包裹", "快件"],
  ["房租", "租金", "房费"],
  ["牛奶", "鲜奶"],
  ["鸡蛋", "蛋"],
  ["水费", "水费单"],
  ["电费", "电费单"],
  ["话费", "手机费"],
  ["机票", "飞机票"],
  ["酒店", "宾馆", "旅馆"],
  ["简历", "cv", "履历"],
  ["体检", "身体检查", "查体"],
  ["开会", "会议", "例会"],
  ["周报", "周总结", "每周汇报"],
  ["月报", "月度总结"],
  ["PPT", "ppt", "演示文稿", "幻灯片"],
  ["发票", "报销单"],
  ["垃圾", "生活垃圾"],
  ["药", "药品"],
  ["书", "书籍"],
  ["驾照", "驾驶证"],
  ["身份证", "证件"],
  ["宽带", "网络费"],
];

const curated = new Map<string, string>();
for (const group of synonymGroups) {
  for (const word of group) curated.set(word, group[0]);
}
// 长的先替换，避免「西红柿」被别的短词先切走。
const curatedEntries = [...curated.entries()].sort(
  (left, right) => right[0].length - left[0].length,
);

/** 归一化的比较键：全半角、大小写、空格都不影响。 */
export function normalizeKey(term: string): string {
  return term.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

export interface LearnedSynonym {
  from: string;
  to: string;
}

/** 学到的词对（from → to），由服务启动或学到新词对时刷新。 */
let learnedEntries: [string, string][] = [];

export function setLearnedSynonyms(pairs: LearnedSynonym[]): void {
  learnedEntries = pairs
    .map((pair): [string, string] => [normalizeKey(pair.from), normalizeKey(pair.to)])
    .filter(([from, to]) => from.length >= 2 && to.length >= 2 && from !== to)
    .sort((left, right) => right[0].length - left[0].length);
}

export function learnedSynonyms(): LearnedSynonym[] {
  return learnedEntries.map(([from, to]) => ({ from, to }));
}

/** 内置表里这个词的标准写法（没有就是 undefined）。 */
export function curatedCanonicalOf(term: string): string | undefined {
  return curated.get(normalizeKey(term));
}

/** 说话时的客套/口头语，比较任务名前先去掉（长词放前面优先匹配）。 */
const fillerPattern = /(帮我|帮忙|麻烦|一下|一下子|记得|提醒我|提醒|顺便|那个|这个|我的|我们|我)/g;
/** 句末语气词。 */
const particlePattern = /[吧呢呀啊哦哈嘛]+$/;
/**
 * 句末的「完成说法」：「土豆买了」「房租交完了」「牛奶盒退掉了」里，剩下的才是任务名。
 * 只匹配句末，所以标题里的「买土豆」不会被削掉。
 */
const completionPattern =
  /(买好|买了|买过|交完|交了|做完了|做完|弄好了|弄好|搞定了|搞定|完成了|完成|取完了|取了|取完|退掉了|退掉|付完了|付完|付了|办完了|办完|写完了|写完|看完了|看完|学完了|学完|洗好了|洗好|修好了|修好|搬完了|搬完|装好了|装好|吃完了|吃完|喝完了|喝完|读完了|读完|记好了|记好|拿好了|拿好|拿了|带好了|带好|带了|送完了|送完|发了|寄了|寄完)(了)?$/;
/** 句末的「了/的」，例如「取快递那条」。 */
const trailingPattern = /(了|的|那条|这条|一条)$/;

export function canonicalize(value: string): string {
  let text = value
    .normalize("NFKC")
    .toLowerCase()
    .replace(fillerPattern, "")
    .replace(/\s+/g, "")
    .replace(completionPattern, "")
    .replace(particlePattern, "")
    .replace(trailingPattern, "");

  // 先应用学到的词对（对话里确认过的），再用内置表兜底。
  for (const [word, target] of learnedEntries) {
    if (text.includes(word)) text = text.split(word).join(target);
  }
  for (const [word, target] of curatedEntries) {
    if (text.includes(word)) text = text.split(word).join(target);
  }
  return text;
}
