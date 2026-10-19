import type { ModelAdapter, ModelReply, ProviderName } from "../providers/types";
import type { ModelOutput } from "../schema";

export function koOutput(): ModelOutput {
  return {
    renderings: {
      formal: { text: "주인공다운 기운이 뚜렷하게 느껴집니다.", why: "자신감 있는 분위기를 격식체로 옮겼다." },
      casual: { text: "완전 주인공 느낌이야.", why: "평범한 말로 분위기를 전했다." },
      meme: { text: "완전 주인공 서사 미쳤다", why: "요즘 쓰는 '서사'로 옮겼다.", exact_match: true },
    },
    terms: [{ term: "it's giving", meaning: "~같은 느낌이 난다는 뜻이다.", origin: "" }],
    caution: "",
  };
}

/** koOutput() with these terms. Meanings are Korean so they pass the en-ko language check. */
export function koOutputWithTerms(...terms: string[]): ModelOutput {
  const out = koOutput();
  out.terms = terms.map((term) => ({ term, meaning: `'${term}'라는 표현을 쓴 것이다.`, origin: "" }));
  return out;
}

/** Adapter that replays canned replies and counts calls. Never touches a real provider. */
export class FakeAdapter implements ModelAdapter {
  calls = 0;

  constructor(
    private readonly replies: (unknown | Error)[],
    readonly provider: ProviderName = "workers-ai",
    readonly model = "fake-model",
  ) {}

  async generate(): Promise<ModelReply> {
    const reply = this.replies[Math.min(this.calls, this.replies.length - 1)];
    this.calls++;
    if (reply instanceof Error) throw reply;
    return { output: reply, usage: { input_tokens: 100, output_tokens: 50 } };
  }
}
