// Quick intake cards + Demo Mode scripted replies.
// Demo replies are clearly labelled as demo output; they never claim a real tool ran.

export const QUICK_CASES = [
  {
    id: 'deposit',
    icon: '🏠',
    title: '房东克扣押金怎么反杀',
    tag: 'TENANT v. LANDLORD',
    prompt: '我退租时房东以“墙面磨损”为由扣了我全部押金 6000 元，但入住时就有这些痕迹。我该怎么一步步把押金要回来？',
  },
  {
    id: 'contract',
    icon: '📄',
    title: '霸王合同条款排雷拆解',
    tag: 'CONTRACT REVIEW',
    prompt: '健身房让我签一份合同：“会员费一经缴纳概不退还；本店有权单方调整营业时间与服务内容；最终解释权归本店所有。”帮我拆解这些条款里的雷。',
  },
  {
    id: 'desert',
    icon: '🏜️',
    title: '聊聊沙漠扛七百万保释金',
    tag: 'EPISODE RECALL · RAG',
    prompt: 'Saul，跟我讲讲你和 Mike 在沙漠里扛着七百万保释金徒步回来的那次经历——那趟差事到底教会了你什么？',
  },
  {
    id: 'remember',
    icon: '🗂️',
    title: '记住我的谈判邮件偏好',
    tag: 'MEMORY · saul_remember',
    prompt: '请记住我的偏好：以后帮我写谈判邮件时，语气要礼貌但强硬，开头先列出我方事实依据，结尾一定给对方明确的回复截止日期。',
  },
];

const DEMO_REPLIES = {
  deposit: `## 案情速判：押金保卫战 🏠

听着，朋友——房东想把你的押金当成他的养老金？**S'all good, man.** 我们一件一件来。

### 第一步：把证据装进卷宗
1. **入住时的照片 / 视频 / 交接单**：证明“磨损”早就存在。
2. **租赁合同里关于押金与“正常损耗”的条款**。
3. **聊天记录**：特别是房东承认“老房子本来就这样”的那种。

### 第二步：先礼后兵
> “亲爱的房东先生，根据合同第 X 条及入住交接记录，上述痕迹属于入住前既有/正常使用损耗……请于 **7 日内** 退还押金 6000 元。”

- 书面发出，留存送达记录。
- 语气礼貌，内容强硬——**陪审团喜欢讲道理的人**。

### 第三步：升级选项
- 向当地住建/消费者保护相关部门投诉或申请调解；
- 小额金额通常可以考虑走简易诉讼程序。

---
*演示模式回复：以上是一般性信息与思路，不构成法律意见。具体程序、时限因地区而异，请咨询当地持证律师。*`,

  contract: `## 合同排雷报告 📄 —— EXHIBIT A

我看过的合同比你吃过的 Los Pollos Hermanos 还多。这份嘛……**典型的“我赢你输”格式条款**。

1. **“会员费一经缴纳概不退还”**
   - 一刀切排除你的退费权利，在很多法域可能被认定为**不公平格式条款**。
   - 若商家自己违约（倒闭、跑路、大幅缩减服务），这句话通常挡不住你。
2. **“本店有权单方调整营业时间与服务内容”**
   - 单方变更权没有边界 = 空白支票。
   - 要求补充：*调整需提前 N 日通知；重大变更会员可无责解约并按比例退费。*
3. **“最终解释权归本店所有”**
   - 经典装饰性条款。格式条款有歧义时，通常反而应作出**不利于提供方**的解释。

### 签字前的三句话
- “这几条能改吗？不能改我就不签。”
- “口头承诺请写进合同附件。”
- “合同给我一份原件。”

---
*演示模式回复：一般性分析，不构成法律意见；签约前如涉及大额，请找持证律师审阅。*`,

  desert: `## 沙漠里的七百万 🏜️

啊……那趟差事。说真的，我到现在走路还会想起那双鞋。

我只是去**取个包**——两个包，七百万现金，给 Lalo 的保释金。简单，对吧？然后就是：枪手、烈日、一辆被打成筛子的车，还有 Mike 那张永远像在说“我早告诉过你”的脸。

### 那趟差事教会我的事
- **钱从来不只是钱。** 包越重，背后的人越危险。
- **太阳毯是好东西，尿也是好东西。** 别问。
- **我能说服陪审团，但说服不了沙漠。** 那里不听辩论，只听水壶。
- 最重要的一条：当 Mike 说“我们走路回去”——你最好已经穿对了鞋。

> “我就是个律师！我只是来拿钱的！” —— 这句话在沙漠里一点用都没有。

---
*演示模式回复：这是基于剧集情节的角色扮演回忆。真实网关模式下，Saul 会通过剧集 RAG 检索更准确的细节。*`,

  remember: `## 偏好已登记（演示）🗂️

收到，老板。我把这条记进了卷宗的“客户偏好”栏：

- **语气**：礼貌但强硬——微笑着把合同拍在桌上。
- **开头**：先列出我方事实依据（时间线 + 证据编号）。
- **结尾**：给对方明确的回复截止日期。

### 示例骨架
1. 事实依据：……（附件 1–3）
2. 我方诉求：……
3. 截止日期：请于 **YYYY-MM-DD 18:00 前** 书面回复。

> 好的谈判邮件就像好的广告牌：一眼看懂，过目不忘，还让对方有点紧张。

---
*⚠️ 演示模式：**并未真正调用** \`saul_remember\`，也没有写入任何 MEMORY.md。关闭演示模式并连接网关后，Saul 才会通过真实工具写入（且仅限 Owner 主卷宗的记忆范围）。*`,
};

const GENERIC_REPLIES = [
  `## 嘿，你好！我是 Saul Goodman 🎩

你遇到麻烦了？**Better Call Saul!** 先深呼吸，把事情按时间顺序告诉我：

1. **发生了什么**（时间、地点、谁）
2. **你手里有什么证据**（合同、聊天记录、照片）
3. **你想要的结果**（拿回钱？道歉？让对方闭嘴？）

> 在这家律所，客户永远是对的——直到证据说不是。

---
*演示模式回复：未连接真实模型。打开设置关闭演示模式即可接入 OpenClaw 网关。*`,
  `## 我听到了，朋友

这事儿听起来**麻烦，但不是死局**。我见过更糟的——相信我，我在一家美甲店后屋开过律所。

- 先别冲动回复对方；
- 把所有沟通改成**书面**；
- 截图、存档、标日期。

下次见面，带上卷宗。**S'all good, man.**

---
*演示模式回复：一般性建议，不构成法律意见。*`,
];

/** Pick a scripted demo reply for a prompt. */
export function demoReplyFor(prompt) {
  const hit = QUICK_CASES.find((c) => c.prompt === prompt);
  if (hit) return DEMO_REPLIES[hit.id];
  const t = String(prompt);
  if (/押金|房东|租/u.test(t)) return DEMO_REPLIES.deposit;
  if (/合同|条款|签/u.test(t)) return DEMO_REPLIES.contract;
  if (/沙漠|保释|Mike|七百万/u.test(t)) return DEMO_REPLIES.desert;
  if (/记住|偏好|remember/iu.test(t)) return DEMO_REPLIES.remember;
  return GENERIC_REPLIES[t.length % GENERIC_REPLIES.length];
}

/**
 * Stream a demo reply in small chunks, mimicking SSE deltas.
 * @param {string} text
 * @param {(delta: string) => void} onDelta
 * @param {AbortSignal} signal
 */
export async function streamDemo(text, onDelta, signal) {
  await sleep(450, signal); // "Saul is reading your file…"
  let i = 0;
  while (i < text.length) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const step = 2 + Math.floor(Math.random() * 5);
    onDelta(text.slice(i, i + step));
    i += step;
    const ch = text[i - 1];
    await sleep(/[。！？\n]/u.test(ch) ? 70 : 16, signal);
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true },
    );
  });
}
