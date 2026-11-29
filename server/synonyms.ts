/**
 * 任务名的「同一件事」归一表。
 *
 * 用户这次说「买土豆」，下次说「买马铃薯」，指的是同一条待办。做法是先把常见同义说法
 * 映射到同一个词，再去做精确匹配和相似度匹配，这样不需要向量检索也能覆盖最常见的换词。
 *
 * 覆盖范围是「人工挑出来的常见说法」，不可能穷尽；对不上时会退回相似度 + 反问用户。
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

const canonical = new Map<string, string>();
for (const group of synonymGroups) {
  for (const word of group) canonical.set(word, group[0]);
}
// 长的先替换，避免「西红柿」被别的短词先切走。
const replacements = [...canonical.entries()].sort(
  (left, right) => right[0].length - left[0].length,
);

/** 说话时的客套/口头语，比较任务名前先去掉，避免影响判断（长词放前面优先匹配）。 */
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
  let text = value.normalize("NFKC").toLowerCase().replace(fillerPattern, "");
  text = text
    .replace(completionPattern, "")
    .replace(particlePattern, "")
    .replace(trailingPattern, "");
  for (const [word, target] of replacements) {
    if (!text.includes(word)) continue;
    text = text.split(word).join(target);
  }
  return text;
}
