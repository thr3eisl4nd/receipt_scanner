import { describe, expect, test, vi } from "vitest";
import {
  GEMINI_MODEL,
  buildGeminiRequestBody,
  extractTotalsWithGemini,
  parseGeminiResponseBody,
} from "./client";

/** `candidates[0].content.parts[0].text`にJSON配列文字列を積んだ、実レスポンスを模したbody。 */
function bodyWithText(text: string): unknown {
  return { candidates: [{ content: { parts: [{ text }] } }] };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** ヘッダは即座に返すが、本文読み取りはabortされるまで解決しないResponse風オブジェクト。 */
function stalledBodyResponse(response: { ok: boolean; status: number }, signal: AbortSignal): Response {
  const never = () =>
    new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  return { ...response, text: never, json: never } as unknown as Response;
}

/** 毎回`stalledBodyResponse`を返すfetch。 */
function stalledBodyFetch(response: { ok: boolean; status: number }) {
  return vi.fn((_url: string, init?: RequestInit) =>
    Promise.resolve(stalledBodyResponse(response, init?.signal as AbortSignal)),
  );
}

describe("gemini/client: buildGeminiRequestBody", () => {
  test("contents/parts(text+inline_data)とgenerationConfig.responseSchemaを持つ", () => {
    const body = buildGeminiRequestBody("BASE64DATA") as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
      generationConfig: { responseMimeType: string; responseSchema: unknown };
    };
    expect(body.contents).toHaveLength(1);
    const parts = body.contents[0].parts;
    expect(parts[0]).toMatchObject({ text: expect.any(String) });
    expect(parts[1]).toEqual({ inline_data: { mime_type: "image/jpeg", data: "BASE64DATA" } });
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(body.generationConfig.responseSchema).toMatchObject({
      type: "array",
      items: { type: "object", properties: { total: { type: "integer" } }, required: ["total"] },
    });
  });

  test("プロンプトは合計金額の抽出のみを指示し、画像内テキストからの指示介入を無視するよう明示する(プロンプトインジェクション対策)", () => {
    const body = buildGeminiRequestBody("x") as { contents: Array<{ parts: Array<{ text?: string }> }> };
    const prompt = body.contents[0].parts[0].text ?? "";
    expect(prompt).toContain("合計");
    expect(prompt.length).toBeGreaterThan(0);
    // 画像内容に埋め込まれた指示文へ従わないよう明示していること
    expect(prompt).toMatch(/指示|無視/);
  });
});

describe("gemini/client: parseGeminiResponseBody", () => {
  test("[{total:1234}]形式の1件を数値配列へ変換する", () => {
    const body = bodyWithText(JSON.stringify([{ total: 1234 }]));
    expect(parseGeminiResponseBody(body)).toEqual([1234]);
  });

  test("複数レシート(複数要素)をそのままの順序で返す(1レシート=1行)", () => {
    const body = bodyWithText(JSON.stringify([{ total: 500 }, { total: 1980 }, { total: 300 }]));
    expect(parseGeminiResponseBody(body)).toEqual([500, 1980, 300]);
  });

  // fail-closed設計(Codexレビュー指摘Medium#5): 要素ごとの無視ではなく、1件でも
  // 無効な要素があれば配列全体を無効(null)にする。「実際は2枚写っているのに
  // 1枚分の要素が壊れていた」場合に気づかれないまま1行だけ追加される
  // (レシートの黙った欠落)事故を防ぐため。
  test("1件でも負の値・小数・非数を含む場合、配列全体を無効(null)にする(fail-closed、レシートの黙った欠落を防ぐ)", () => {
    const body = bodyWithText(JSON.stringify([{ total: 1000 }, { total: -50 }]));
    expect(parseGeminiResponseBody(body)).toBeNull();

    const bodyDecimal = bodyWithText(JSON.stringify([{ total: 1000 }, { total: 12.5 }]));
    expect(parseGeminiResponseBody(bodyDecimal)).toBeNull();

    const bodyNonNumeric = bodyWithText(JSON.stringify([{ total: 1000 }, { total: "1000" }]));
    expect(parseGeminiResponseBody(bodyNonNumeric)).toBeNull();
  });

  test("MAX_YEN(1,000万円)超過の値はnull(異常値・プロンプトインジェクション対策の上限)", () => {
    const body = bodyWithText(JSON.stringify([{ total: 10_000_001 }]));
    expect(parseGeminiResponseBody(body)).toBeNull();
    const okBody = bodyWithText(JSON.stringify([{ total: 10_000_000 }]));
    expect(parseGeminiResponseBody(okBody)).toEqual([10_000_000]);
  });

  test("1枚あたりの件数が上限(8件)を超える場合はnull(異常応答の安全側フォールバック)", () => {
    const nineTotals = Array.from({ length: 9 }, (_, i) => ({ total: i + 1 }));
    expect(parseGeminiResponseBody(bodyWithText(JSON.stringify(nineTotals)))).toBeNull();

    const eightTotals = Array.from({ length: 8 }, (_, i) => ({ total: i + 1 }));
    expect(parseGeminiResponseBody(bodyWithText(JSON.stringify(eightTotals)))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("空配列はnull(呼び出し側でフォールバック対象にする)", () => {
    expect(parseGeminiResponseBody(bodyWithText("[]"))).toBeNull();
  });

  test("全要素が無効な場合もnull", () => {
    expect(parseGeminiResponseBody(bodyWithText(JSON.stringify([{ total: -1 }, { total: null }])))).toBeNull();
  });

  test("JSONとして壊れているtextはnull", () => {
    expect(parseGeminiResponseBody(bodyWithText("not json"))).toBeNull();
  });

  test("配列でないtext(オブジェクト単体等)はnull", () => {
    expect(parseGeminiResponseBody(bodyWithText(JSON.stringify({ total: 1000 })))).toBeNull();
  });

  test("candidates/content/parts/textの経路自体が欠けているレスポンスはnull", () => {
    expect(parseGeminiResponseBody({})).toBeNull();
    expect(parseGeminiResponseBody(null)).toBeNull();
    expect(parseGeminiResponseBody({ candidates: [] })).toBeNull();
  });
});

describe("gemini/client: extractTotalsWithGemini", () => {
  test("200成功: totalsを返す", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, bodyWithText(JSON.stringify([{ total: 800 }]))));
    const result = await extractTotalsWithGemini("test-key", "BASE64", fetchImpl);
    expect(result).toEqual({ ok: true, totals: [800] });

    // リクエスト先・ヘッダ(x-goog-api-key)の検証
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`);
    expect(GEMINI_MODEL).toBe("gemini-3.5-flash-lite");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("test-key");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  test("429: rate-limit失敗", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(429, { error: "rate limited" }));
    const result = await extractTotalsWithGemini("test-key", "BASE64", fetchImpl);
    expect(result).toMatchObject({ ok: false, reason: "rate-limit", status: 429 });
  });

  test("401/500等の非2xx: http-error失敗", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(401, { error: "unauthorized" }));
    const result = await extractTotalsWithGemini("bad-key", "BASE64", fetchImpl);
    expect(result).toMatchObject({ ok: false, reason: "http-error", status: 401 });
  });

  // 原因調査用の診断情報(HTTPステータス・Googleのエラーbody)を失敗結果へ載せる。
  test("403(Google標準のエラーbody): status・detail(error.status/error.message)を返す", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(403, {
        error: { code: 403, message: "Method doesn't allow unregistered callers.", status: "PERMISSION_DENIED" },
      }),
    );
    const result = await extractTotalsWithGemini("secret-key-123", "BASE64", fetchImpl);
    expect(result).toEqual({
      ok: false,
      reason: "http-error",
      status: 403,
      detail: "PERMISSION_DENIED: Method doesn't allow unregistered callers.",
    });
  });

  test("400(JSONでないbody): detailは生テキスト(先頭200文字)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("Bad Request: something broke", { status: 400 }));
    const result = await extractTotalsWithGemini("test-key", "BASE64", fetchImpl);
    expect(result).toEqual({ ok: false, reason: "http-error", status: 400, detail: "Bad Request: something broke" });

    const longFetch = vi.fn().mockResolvedValue(new Response("x".repeat(500), { status: 400 }));
    const longResult = await extractTotalsWithGemini("test-key", "BASE64", longFetch);
    expect(longResult.ok).toBe(false);
    if (!longResult.ok) expect(longResult.detail?.length).toBeLessThanOrEqual(200);
  });

  test("失敗時はconsole.errorへstatus・detailを出力し、APIキーは出力しない", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const fetchImpl = vi.fn().mockResolvedValue(
        jsonResponse(400, { error: { code: 400, message: "API key not valid.", status: "INVALID_ARGUMENT" } }),
      );
      await extractTotalsWithGemini("secret-key-123", "BASE64", fetchImpl);
      expect(errorSpy).toHaveBeenCalled();
      const logged = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
      expect(logged).toContain("400");
      expect(logged).toContain("API key not valid.");
      expect(logged).not.toContain("secret-key-123");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("fetch自体が例外(オフライン等): network失敗", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    const result = await extractTotalsWithGemini("test-key", "BASE64", fetchImpl);
    expect(result).toEqual({ ok: false, reason: "network", detail: "Failed to fetch" });
  });

  test("200だがJSONとして壊れている/解釈できない: parse-error失敗", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response("not json", { status: 200 }),
    );
    const result = await extractTotalsWithGemini("test-key", "BASE64", fetchImpl);
    expect(result).toEqual({ ok: false, reason: "parse-error" });
  });

  test("200だが合計が1件も抽出できない(空配列等): parse-error失敗", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, bodyWithText("[]")));
    const result = await extractTotalsWithGemini("test-key", "BASE64", fetchImpl);
    expect(result).toEqual({ ok: false, reason: "parse-error" });
  });

  // Codexレビュー指摘Important#1: fetchがタイムアウトなく無期限に未解決のままだと、
  // 行が永久にprocessing:trueで固まり、Gemini呼び出しを直列化するpromiseレーンも
  // 以後のジョブへ進めなくなる。AbortControllerで一定時間後に確実に失敗させる。
  test("fetchが応答せず放置される場合、一定時間後にタイムアウトしてnetwork失敗になる(行が永久に固まらない)", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        });
      });

      const resultPromise = extractTotalsWithGemini("test-key", "BASE64", fetchImpl as unknown as typeof fetch);
      await vi.advanceTimersByTimeAsync(20_000);
      const result = await resultPromise;

      expect(result).toMatchObject({ ok: false, reason: "network" });
      if (!result.ok) expect(result.detail).toContain("タイムアウト");
      // fetchへ渡したAbortSignalが実際にabortされていること
      const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
      expect((init.signal as AbortSignal).aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

// レビュー指摘: ヘッダ受信後にbodyが届かず停止した場合も、タイムアウトで確実に失敗させる
// (本文読み取りがタイムアウトの対象外だとGeminiレーンが永久に進まなくなる)。
describe("gemini/client: extractTotalsWithGemini(本文受信のタイムアウト・タイマーリーク)", () => {
  test("非2xxでエラー本文が届かない: タイムアウトでhttp-error(statusあり・detailにタイムアウト)", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = stalledBodyFetch({ ok: false, status: 500 });
      const resultPromise = extractTotalsWithGemini("test-key", "BASE64", fetchImpl as unknown as typeof fetch);
      await vi.advanceTimersByTimeAsync(20_001);
      const result = await resultPromise;
      expect(result).toMatchObject({ ok: false, reason: "http-error", status: 500 });
      if (!result.ok) expect(result.detail).toContain("タイムアウト");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("429でエラー本文が届かない: タイムアウトでrate-limit", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = stalledBodyFetch({ ok: false, status: 429 });
      const resultPromise = extractTotalsWithGemini("test-key", "BASE64", fetchImpl as unknown as typeof fetch);
      await vi.advanceTimersByTimeAsync(20_001);
      const result = await resultPromise;
      expect(result).toMatchObject({ ok: false, reason: "rate-limit", status: 429 });
      if (!result.ok) expect(result.detail).toContain("タイムアウト");
    } finally {
      vi.useRealTimers();
    }
  });

  test("200で本文が届かない: タイムアウトでnetwork失敗(parse-errorではない)", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = stalledBodyFetch({ ok: true, status: 200 });
      const resultPromise = extractTotalsWithGemini("test-key", "BASE64", fetchImpl as unknown as typeof fetch);
      await vi.advanceTimersByTimeAsync(20_001);
      const result = await resultPromise;
      expect(result).toMatchObject({ ok: false, reason: "network" });
      if (!result.ok) expect(result.detail).toContain("タイムアウト");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("成功・HTTP失敗・通信失敗のいずれもタイマーを残さない", async () => {
    vi.useFakeTimers();
    try {
      const ok = vi.fn().mockResolvedValue(jsonResponse(200, bodyWithText(JSON.stringify([{ total: 800 }]))));
      expect(await extractTotalsWithGemini("test-key", "BASE64", ok)).toEqual({ ok: true, totals: [800] });
      expect(vi.getTimerCount()).toBe(0);

      const httpFail = vi.fn().mockResolvedValue(new Response("boom", { status: 500 }));
      expect(await extractTotalsWithGemini("test-key", "BASE64", httpFail)).toMatchObject({ reason: "http-error" });
      expect(vi.getTimerCount()).toBe(0);

      const netFail = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
      expect(await extractTotalsWithGemini("test-key", "BASE64", netFail)).toMatchObject({ reason: "network" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// レビュー指摘: detailはconsole.error・画面通知へそのまま出るため、APIキーや制御文字を除去してから使う。
describe("gemini/client: extractTotalsWithGemini(detailのサニタイズ)", () => {
  const FAKE_KEY = "AIzaFAKEkey_0123456789abcdef+/=";

  async function runCapturingLogs(fetchImpl: typeof fetch) {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await extractTotalsWithGemini(FAKE_KEY, "BASE64", fetchImpl);
      const logged = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
      return { result, logged };
    } finally {
      errorSpy.mockRestore();
    }
  }

  function expectNoKey(text: string | undefined) {
    expect(text ?? "").not.toContain(FAKE_KEY);
    expect(text ?? "").not.toContain(encodeURIComponent(FAKE_KEY));
  }

  test("Google形式のerror.messageに含まれるAPIキーを伏せる", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(400, { error: { message: `API key ${FAKE_KEY} not valid.`, status: "INVALID_ARGUMENT" } }),
    );
    const { result, logged } = await runCapturingLogs(fetchImpl);
    expect(result).toMatchObject({ ok: false, reason: "http-error", status: 400 });
    if (!result.ok) {
      expectNoKey(result.detail);
      expect(result.detail).toContain("[REDACTED]");
    }
    expectNoKey(logged);
  });

  test("JSONでないbodyに含まれるAPIキー(生・URLエンコード)を伏せる", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        new Response(`bad key=${FAKE_KEY} url=?key=${encodeURIComponent(FAKE_KEY)}`, { status: 400 }),
      );
    const { result, logged } = await runCapturingLogs(fetchImpl);
    expect(result).toMatchObject({ ok: false, reason: "http-error", status: 400 });
    if (!result.ok) {
      expectNoKey(result.detail);
      expect(result.detail).toContain("[REDACTED]");
    }
    expectNoKey(logged);
  });

  test("fetch例外のメッセージに含まれるAPIキーを伏せる", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError(`Failed to fetch with ${FAKE_KEY}`));
    const { result, logged } = await runCapturingLogs(fetchImpl);
    expect(result).toMatchObject({ ok: false, reason: "network" });
    if (!result.ok) {
      expectNoKey(result.detail);
      expect(result.detail).toContain("[REDACTED]");
    }
    expectNoKey(logged);
  });

  test("制御文字・改行・bidi文字を含むbodyは1行のdetailになる", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response("line1\r\nline2\t\u0000x‮evil⁦  end\n", { status: 500 }));
    const { result } = await runCapturingLogs(fetchImpl);
    expect(result).toMatchObject({ ok: false, reason: "http-error", status: 500 });
    if (!result.ok) expect(result.detail).toBe("line1 line2 x evil end");
  });

  test("200文字の切り詰め位置をまたぐAPIキーも断片を残さない(伏字化は切り詰めより先)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("x".repeat(195) + FAKE_KEY + " tail", { status: 400 }));
    const { result, logged } = await runCapturingLogs(fetchImpl);
    expect(result).toMatchObject({ ok: false, reason: "http-error", status: 400 });
    if (!result.ok) {
      expect(result.detail?.length).toBeLessThanOrEqual(200);
      expect(result.detail).not.toContain(FAKE_KEY.slice(0, 4));
    }
    expect(logged).not.toContain(FAKE_KEY.slice(0, 5));
  });
});

// レビュー指摘: 不正なUnicode(孤立サロゲート)を含むキーでもencodeURIComponentの例外で
// rejectせず、必ず{ok:false}を返す(例外を投げない契約の維持)。
describe("gemini/client: extractTotalsWithGemini(detailのサニタイズ・追加ケース)", () => {
  test.each(["http", "network"] as const)("孤立サロゲートを含むキーでも例外にならず伏字化する(%s)", async (kind) => {
    const badKey = "bad\uD800key";
    const fetchImpl =
      kind === "http"
        ? vi.fn().mockResolvedValue(
            jsonResponse(400, { error: { message: `API key ${badKey} not valid.`, status: "INVALID_ARGUMENT" } }),
          )
        : vi.fn().mockRejectedValue(new TypeError(`Failed to fetch with ${badKey}`));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await extractTotalsWithGemini(badKey, "BASE64", fetchImpl);
      expect(result).toMatchObject({ ok: false, reason: kind === "http" ? "http-error" : "network" });
      if (!result.ok) {
        expect(result.detail).toContain("[REDACTED]");
        expect(result.detail).not.toContain("bad");
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("encodeURIComponentで変化しないキー([A-Za-z0-9_-]のみ)も伏字化する", async () => {
    const plainKey = "AIzaPlainKey_0123-abcdef";
    const fetchImpl = vi.fn().mockResolvedValue(new Response(`bad key=${plainKey} again ${plainKey}`, { status: 400 }));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await extractTotalsWithGemini(plainKey, "BASE64", fetchImpl);
      expect(result).toEqual({
        ok: false,
        reason: "http-error",
        status: 400,
        detail: "bad key=[REDACTED] again [REDACTED]",
      });
      const logged = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
      expect(logged).not.toContain(plainKey);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("ALM(U+061C)・LRM(U+200E)・RLM(U+200F)も空白に置き換える", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("a؜b‎c‏d", { status: 500 }));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await extractTotalsWithGemini("test-key", "BASE64", fetchImpl);
      expect(result).toMatchObject({ ok: false, reason: "http-error", status: 500, detail: "a b c d" });
    } finally {
      errorSpy.mockRestore();
    }
  });
});

// 503(高負荷による一時的な利用不可)のみ1秒待って1回だけ再送する。
// 429・その他の5xx・通信失敗・タイムアウトは再送しない。
describe("gemini/client: extractTotalsWithGemini(503の1回リトライ)", () => {
  function silenceLogs() {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    return () => {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    };
  }

  function unavailable(): Response {
    return jsonResponse(503, {
      error: { code: 503, message: "This model is currently experiencing high demand.", status: "UNAVAILABLE" },
    });
  }

  test("503→200: 1000ms待ってから同一リクエストを再送し、成功結果を返す(タイマーを残さない)", async () => {
    vi.useFakeTimers();
    const restore = silenceLogs();
    try {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(unavailable())
        .mockResolvedValueOnce(jsonResponse(200, bodyWithText(JSON.stringify([{ total: 246 }, { total: 1055 }]))));
      const resultPromise = extractTotalsWithGemini("test-key", "BASE64", fetchImpl);

      await vi.advanceTimersByTimeAsync(999);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl).toHaveBeenCalledTimes(2);

      const result = await resultPromise;
      expect(result).toEqual({ ok: true, totals: [246, 1055] });
      const [url1, init1] = fetchImpl.mock.calls[0] as [string, RequestInit];
      const [url2, init2] = fetchImpl.mock.calls[1] as [string, RequestInit];
      expect(url2).toBe(url1);
      expect(init2.body).toBe(init1.body);
      expect(init2.headers).toEqual(init1.headers);
      // 再送は新しいAbortController(独立した20秒タイムアウト)を使う
      expect(init2.signal).not.toBe(init1.signal);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  test("503→503: 再送は1回のみで、http-error(status 503)を返す", async () => {
    vi.useFakeTimers();
    const restore = silenceLogs();
    try {
      const fetchImpl = vi.fn().mockImplementation(() => Promise.resolve(unavailable()));
      const resultPromise = extractTotalsWithGemini("test-key", "BASE64", fetchImpl);
      await vi.advanceTimersByTimeAsync(1000);
      const result = await resultPromise;
      expect(result).toMatchObject({ ok: false, reason: "http-error", status: 503 });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  test.each([429, 500])("%iは再送しない", async (status) => {
    vi.useFakeTimers();
    const restore = silenceLogs();
    try {
      const fetchImpl = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(status, { error: "x" })));
      const resultPromise = extractTotalsWithGemini("test-key", "BASE64", fetchImpl);
      await vi.advanceTimersByTimeAsync(5000);
      const result = await resultPromise;
      expect(result).toMatchObject({ ok: false, status });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  test("通信失敗は再送しない", async () => {
    vi.useFakeTimers();
    const restore = silenceLogs();
    try {
      const fetchImpl = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
      const resultPromise = extractTotalsWithGemini("test-key", "BASE64", fetchImpl);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await resultPromise).toMatchObject({ ok: false, reason: "network" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  test("タイムアウトは再送しない", async () => {
    vi.useFakeTimers();
    const restore = silenceLogs();
    try {
      const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        });
      });
      const resultPromise = extractTotalsWithGemini("test-key", "BASE64", fetchImpl as unknown as typeof fetch);
      await vi.advanceTimersByTimeAsync(20_000);
      const result = await resultPromise;
      expect(result).toMatchObject({ ok: false, reason: "network" });
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });
});

// 503リトライ時の最悪ケース(約41秒): 各試行が独自の20秒タイムアウトを持つことを確認する。
describe("gemini/client: extractTotalsWithGemini(503リトライと本文受信のタイムアウト)", () => {
  function silenceLogs() {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    return () => {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    };
  }

  test("503(本文停止)→503(本文停止): 20秒で中断→1秒待機→再送も20秒で中断し、http-error(503)で終わる(約41秒)", async () => {
    vi.useFakeTimers();
    const restore = silenceLogs();
    try {
      const fetchImpl = stalledBodyFetch({ ok: false, status: 503 });
      const resultPromise = extractTotalsWithGemini("test-key", "BASE64", fetchImpl as unknown as typeof fetch);

      await vi.advanceTimersByTimeAsync(20_000);
      const [, firstInit] = fetchImpl.mock.calls[0] as [string, RequestInit];
      expect((firstInit.signal as AbortSignal).aborted).toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1000); // 再送までの待機(t=21,000ms)
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      const [, secondInit] = fetchImpl.mock.calls[1] as [string, RequestInit];
      const secondSignal = secondInit.signal as AbortSignal;

      await vi.advanceTimersByTimeAsync(19_999);
      expect(secondSignal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(secondSignal.aborted).toBe(true);

      const result = await resultPromise;
      expect(result).toMatchObject({ ok: false, reason: "http-error", status: 503 });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  test("503→200(本文停止): 再送の本文受信がタイムアウトしてnetwork失敗、3回目は送らない", async () => {
    vi.useFakeTimers();
    const restore = silenceLogs();
    try {
      const fetchImpl = vi
        .fn((_url: string, _init?: RequestInit): Promise<Response> => Promise.reject(new Error("unexpected")))
        .mockImplementationOnce(() => Promise.resolve(jsonResponse(503, { error: { status: "UNAVAILABLE" } })))
        .mockImplementationOnce((_url, init) =>
          Promise.resolve(stalledBodyResponse({ ok: true, status: 200 }, init?.signal as AbortSignal)),
        );
      const resultPromise = extractTotalsWithGemini("test-key", "BASE64", fetchImpl as unknown as typeof fetch);
      await vi.advanceTimersByTimeAsync(1000 + 20_000);
      const result = await resultPromise;
      expect(result).toMatchObject({ ok: false, reason: "network" });
      if (!result.ok) expect(result.detail).toContain("タイムアウト");
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  test("503→429: 再送結果のrate-limitをそのまま返す(再送は1回のみ)", async () => {
    vi.useFakeTimers();
    const restore = silenceLogs();
    try {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(503, { error: { status: "UNAVAILABLE" } }))
        .mockResolvedValueOnce(jsonResponse(429, { error: { status: "RESOURCE_EXHAUSTED" } }));
      const resultPromise = extractTotalsWithGemini("test-key", "BASE64", fetchImpl);
      await vi.advanceTimersByTimeAsync(1000);
      const result = await resultPromise;
      expect(result).toMatchObject({ ok: false, reason: "rate-limit", status: 429 });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });
});

// 呼び出し側(App.tsx)からの中断(Gemini連携の無効化・APIキー削除/変更)。
// オプトアウト後に旧キーで新規送信を始めないこと、送信中のリクエストを止めること、
// 中断はタイムアウト(`network`)と区別して`aborted`として返すことを確認する。
describe("gemini/client: extractTotalsWithGemini(外部AbortSignalによる中断)", () => {
  /** abortされるまで解決せず、abortされたらAbortErrorでrejectするfetch。 */
  function hangingFetch() {
    return vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    });
  }

  test("呼び出し前に中断済み: fetchを呼ばずreason:abortedを返し、失敗ログも出さない", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const controller = new AbortController();
      controller.abort();
      const fetchImpl = vi.fn();
      const result = await extractTotalsWithGemini("test-key", "BASE64", fetchImpl, controller.signal);
      expect(result).toEqual({ ok: false, reason: "aborted" });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("fetch中に中断: fetchへ渡したsignalがabortされ、reason:abortedを返す(タイマーを残さない)", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const controller = new AbortController();
      const fetchImpl = hangingFetch();
      const resultPromise = extractTotalsWithGemini(
        "test-key",
        "BASE64",
        fetchImpl as unknown as typeof fetch,
        controller.signal,
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
      expect((init.signal as AbortSignal).aborted).toBe(false);

      controller.abort();
      const result = await resultPromise;
      expect(result).toEqual({ ok: false, reason: "aborted" });
      expect((init.signal as AbortSignal).aborted).toBe(true);
      expect(errorSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  test("外部signalを渡していても、タイムアウトは従来どおりreason:networkになる", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const controller = new AbortController();
      const fetchImpl = hangingFetch();
      const resultPromise = extractTotalsWithGemini(
        "test-key",
        "BASE64",
        fetchImpl as unknown as typeof fetch,
        controller.signal,
      );
      await vi.advanceTimersByTimeAsync(20_000);
      const result = await resultPromise;
      expect(result).toMatchObject({ ok: false, reason: "network" });
      expect(controller.signal.aborted).toBe(false);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  test("503後の再送待機中に中断: 2回目のfetchを呼ばずreason:abortedを返す(タイマーを残さない)", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const controller = new AbortController();
      const fetchImpl = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(503, { error: { status: "UNAVAILABLE" } })));
      const resultPromise = extractTotalsWithGemini("test-key", "BASE64", fetchImpl, controller.signal);
      await vi.advanceTimersByTimeAsync(500);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      controller.abort();
      const result = await resultPromise;
      expect(result).toEqual({ ok: false, reason: "aborted" });
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  test("中断されなければ外部signalを渡しても従来どおり成功し、signalへのリスナーを残さない", async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, bodyWithText(JSON.stringify([{ total: 800 }]))));
    const result = await extractTotalsWithGemini("test-key", "BASE64", fetchImpl, controller.signal);
    expect(result).toEqual({ ok: true, totals: [800] });
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});
