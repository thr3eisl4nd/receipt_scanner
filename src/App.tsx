import { useEffect, useReducer, useRef, useState } from "react";
import { AddReceiptButtons } from "./components/AddReceiptButtons";
import { PeopleManager } from "./components/PeopleManager";
import { ReceiptRow } from "./components/ReceiptRow";
import { ManualEntryForm } from "./components/ManualEntryForm";
import { SummaryPanel } from "./components/SummaryPanel";
import { DiagnosticsCopyButton } from "./components/DiagnosticsCopyButton";
import {
  createOcrQueue,
  type OcrQueue,
  type QueueStatusEvent,
  type NormalizedRect,
  type RegionGroupFlags,
  type PhotoDiagnostics,
} from "./ocr/queue";
import { createPpuPaddleEngine } from "./ocr/ppuPaddleEngine";
import { extractTotalFromText } from "./extract/extractTotalFromText";
import { reducer, toPersisted, fromPersisted, computeTotals, nextReceiptLabel, type AppState, type RowPatch } from "./state/reducer";
import { saveState, loadState, currentMonth } from "./state/storage";
import { GeminiSettingsPanel } from "./components/GeminiSettingsPanel";
import {
  loadGeminiSettings,
  saveGeminiApiKey,
  saveGeminiEnabled,
  forgetGeminiSettings,
  isGeminiActive,
  type GeminiSettings,
} from "./gemini/settings";
import { runGeminiPhotoJob, type GeminiPhotoJobResult } from "./gemini/photoJob";
import type { Row } from "./types";

const yen = (n: number) => n.toLocaleString("ja-JP");

/** task-26(Gemini連携): Gemini呼び出し失敗→内蔵OCRフォールバック時の通知文言。
 *  原因別に案内を変え、未知の理由(将来`GeminiExtractFailureReason`が増えた場合等)は
 *  汎用文言にフォールバックする。 */
const GEMINI_FALLBACK_MESSAGES: Record<string, string> = {
  "rate-limit": "Geminiの利用上限に達したため、内蔵OCRで読み取ります",
  network: "Geminiに接続できなかったため、内蔵OCRで読み取ります",
  "http-error": "Gemini呼び出しに失敗したため、内蔵OCRで読み取ります",
  "parse-error": "Geminiの応答を解釈できなかったため、内蔵OCRで読み取ります",
  "encode-error": "画像の変換に失敗したため、内蔵OCRで読み取ります",
  // "aborted"(ユーザー自身による無効化・APIキー削除/変更での中止)は失敗ではないため
  // 通知自体を出さない(`runGeminiForRow`参照)。ここには文言を用意しない。
};

// 初回起動(永続化データが無い)時のデフォルト状態は人1人・初期名「わたし」(設計ドキュメント§14.1)。
const initialState = (): AppState => {
  const persisted = loadState();
  return persisted
    ? fromPersisted(persisted)
    : {
        month: currentMonth(),
        people: [{ id: crypto.randomUUID(), name: "わたし", colorIndex: 0 }],
        rows: [],
        saveFailed: false,
      };
};

/**
 * 失敗行の再試行(Codexレビュー指摘I8)・v1.3(§16.4)の領域再試行の両方を表す再試行元。
 * - `crop`未指定: 写真全体を新規写真として検出からやり直す(従来の再試行、および
 *   §16.5「写真全体を1枚として読み直す」)。
 * - `crop`指定: 特定の1領域だけを元解像度から再クロップする(分割された1行の再試行)。
 * - `forceSingle`指定: 検出をスキップし、写真全体を1領域として強制的に読み直す
 *   (§16.5の回復導線専用。誤って2分割された場合の回復)。一度forceSingleで読み直した
 *   行は、その後の通常の「再試行」でもforceSingleを維持する(Codexレビュー最終ゲート
 *   指摘I5: 維持しないと、写真全体読み直しの失敗後に「再試行」を押すと通常の検出
 *   経路へ戻ってしまい、再び誤分割されうる)。
 * - `forceNonAutoHigh`指定: `crop`指定の再試行元が、元々`ambiguous`(§16.3安全弁)
 *   だった領域である場合にtrueを保持する(Codexレビュー最終ゲート指摘C1)。再試行の
 *   たびにqueueへ渡し直し、auto-high禁止を再試行後も維持する。
 */
type RetrySource = { file: File; crop?: NormalizedRect; forceSingle?: boolean; forceNonAutoHigh?: boolean };

/**
 * 写真単位のグループ管理(v1.3 §16.5)。photoIdをRowに持たせず、refのMap(非永続)で
 * 管理する(PersistedStateスキーマは変更しない)。1枚の写真が複数領域(レシート)に
 * 分割された場合のみエントリを持つ(領域が1つの場合はグループを作らない=既存の
 * 1枚運用と変わらない)。
 */
type PhotoGroup = {
  file: File;
  rowIds: string[];
  ambiguous: boolean;
  nearLimit: boolean;
};

export default function App() {
  const [state, dispatch] = useReducer(reducer, undefined, initialState);
  const [ocrEvent, setOcrEvent] = useState<QueueStatusEvent | null>(null);
  // task-26(Gemini連携、設計ドキュメント§19): APIキー・有効フラグは`PersistedState`
  // (state.rows/people)とは別のlocalStorage名前空間(`src/gemini/settings.ts`)に
  // 保存する(オーケストレーター指示: PersistedStateスキーマは変更禁止)。読み込みは
  // マウント時1回のみ(他タブでの変更は追随しない、既存`loadState`と同じ簡潔さ)。
  const [geminiSettings, setGeminiSettings] = useState<GeminiSettings>(() => loadGeminiSettings());
  // Gemini呼び出し失敗→内蔵OCRへの自動フォールバック発生時の通知(task-26)。
  // role="alert"で即座に読み上げ、一定時間後に自動的に消える(Codexレビュー方針:
  // 恒久的なバナーにすると複数回フォールバックが起きた際に画面を占有し続ける)。
  const [geminiNotice, setGeminiNotice] = useState<string | null>(null);
  const geminiNoticeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Gemini呼び出しを直列実行するための単純なpromiseレーン(`src/ocr/queue.ts`の
  // `runExclusive`と同じ考え方)。無料枠のレート制限(RPM)を考慮し、複数写真を
  // 同時追加してもGemini呼び出しは1件ずつ順に送る。
  const geminiLaneRef = useRef<Promise<void>>(Promise.resolve());
  // セキュリティ修正(無効化・APIキー削除/変更後も待機中の写真が旧キーで送られ続ける問題):
  // `chainGeminiJob`がレーンへ積むのは取り込み時点のレンダーの`runGeminiForRow`クロージャ
  // であり、そこから見える`geminiSettings`(state)は古いままになる。そのため
  // - `geminiSettingsRef`: 設定変更ハンドラ内で(再レンダーを待たず)同期的に更新する
  //   最新設定。送信可否の判定・送信に使うAPIキーは必ずここから読む。
  // - `geminiEpochRef`: 「オプトアウト相当の設定変更(キーの値が変わった・無効化された)」の
  //   たびに進める世代。ジョブは登録時の世代を捕捉し、実行開始時に一致しなければ送らない
  //   (一度無効化→すぐ再有効化、のように最新設定だけ見ると区別できない場合も止めるため)。
  // - `geminiAbortControllersRef`: 送信中ジョブの`AbortController`。世代を進める際に
  //   全てabortし、fetch・503再送待ちを即座に中断する。
  const geminiSettingsRef = useRef(geminiSettings);
  const geminiEpochRef = useRef(0);
  const geminiAbortControllersRef = useRef(new Set<AbortController>());
  const seenFiles = useRef(new Set<string>());
  // アンマウント時のクリーンアップ(サムネイルURL解放)用に最新のrowsを参照できるようにする。
  const rowsRef = useRef(state.rows);
  rowsRef.current = state.rows;
  // pagehide時の同期保存(下記useEffect参照)用に、常に最新のstate全体を参照できるようにする。
  const stateRef = useRef(state);
  stateRef.current = state;
  // OCRキューはuseEffect内(useMemoではなく)で生成する(Codexレビュー指摘I2)。
  // StrictModeの開発時二重effect実行(mount→cleanup→mount)でも、cleanupのたびに
  // 新しいengine/queueが作られ直すため、「dispose済みの古いqueueを実運用でも
  // 使い続けてしまう」事故が起きない。onFiles等からは常にqueueRef経由で参照する。
  const queueRef = useRef<OcrQueue | null>(null);
  // 失敗行の再試行(I8)・v1.3領域再試行(§16.4)用に、追加時のRetrySourceをid別に保持する。
  // 行削除時にクリアする。
  const retryFilesRef = useRef(new Map<string, RetrySource>());
  // v1.3(§16.5): 写真単位のグループ管理(非永続、photoJobId→グループ)。1枚の写真が
  // 複数領域に分割された場合のみエントリを持つ。
  const photoGroupRef = useRef(new Map<string, PhotoGroup>());
  // task-22: 実機診断データ(直近の写真ジョブ1件分のみ、非永続)。iPhone Safari固有の
  // マルチレシート誤分割調査用に、ユーザーが問題を感じた写真の検出結果を1タップで
  // 回収できるようにする。画像データ・OCR認識テキストは持たない(`PhotoDiagnostics`参照)。
  // 複数写真を続けて取り込んだ場合は最新の1件で上書きする(履歴は保持しない、
  // Appのstate/永続化スキーマに影響を与えないためrefで持つ)。
  const lastDiagnosticsRef = useRef<PhotoDiagnostics | null>(null);
  // 印字アニメーションのstagger遅延(ms)をid別に保持する(Codexレビュー v1.2再指摘I5)。
  // 「追加バッチ内のindex」から算出し、ReceiptRowへそのままpropとして渡す。一覧全体の
  // 通し番号から逆算する旧実装は、既存行が10件以上ある状態で1件だけ追加しても
  // 540ms待たされ、複数件同時追加時は全新規行が上限の540msに丸められてstaggerが
  // 消えるバグがあった。行削除・月次リセット時にエントリを解放する。
  const printDelayByIdRef = useRef(new Map<string, number>());
  // 行(row)とOCR「試行(job)」を分離して追跡する(Codexレビュー再指摘C1)。
  // queue.enqueue()に渡すidを行idそのものにしていると、「OCR-A実行中→ユーザーが
  // 空欄確定(processing:false)→再試行でprocessing:trueに戻しOCR-Bをenqueue→
  // 古いOCR-Aの結果が遅れて到着」という順序で、`row.processing===true`だけを見る
  // ガードが世代を区別できず、Bではなく古いAの結果が適用されてしまう。
  // enqueueのたびに新しいjobIdを発行し、「行に対して今アクティブなjobId」と
  // 一致する結果だけを適用する。
  const activeJobRef = useRef(new Map<string, string>()); // rowId -> 現在アクティブなjobId
  const jobRowRef = useRef(new Map<string, string>()); // jobId -> rowId

  /**
   * 行(rowId)に紐づく現在アクティブなjobをすべてのMapから外す(Codexレビュー再指摘・
   * Minor: `activeJobRef`を上書きするだけだと`jobRowRef`側に逆引きエントリが残り、
   * 再試行を繰り返すたびに解放されないエントリが積み上がる)。
   */
  function invalidateJobForRow(rowId: string): void {
    const jobId = activeJobRef.current.get(rowId);
    activeJobRef.current.delete(rowId);
    if (jobId) jobRowRef.current.delete(jobId);
  }

  /**
   * 行の状態が「もうfailedではない」(=成功して確定した、または手修正で確定した)へ
   * 遷移した際、再試行用に保持していた元Fileを解放する(Codexレビュー再指摘Important:
   * `retryFilesRef`が成功済み行のFileまでセッション終了まで保持し続けており、
   * サムネイルを320pxへ縮小した効果を大量取り込み時に無効化していた)。
   */
  function releaseRetryFileIfResolved(rowId: string, patch: RowPatch): void {
    if (patch.status !== undefined && patch.status !== "failed") {
      retryFilesRef.current.delete(rowId);
    }
  }

  useEffect(() => {
    const engine = createPpuPaddleEngine();

    function resolveActiveRow(jobId: string): { rowId: string; row: Row } | null {
      const rowId = jobRowRef.current.get(jobId);
      if (!rowId) return null;
      if (activeJobRef.current.get(rowId) !== jobId) return null; // 再試行等で無効化された古いjob
      const row = rowsRef.current.find((r) => r.id === rowId);
      if (!row) return null; // 削除済み行
      return { rowId, row };
    }

    const queue = createOcrQueue(engine, {
      onStatus: (event) => setOcrEvent(event),
      // v1.3(§16.4): パス1(検出)完了時、1枚の写真が複数領域(レシート)に分割された
      // ことの通知。プレースホルダ行(=写真1枚分の当初の行)をN行へ原子的に置換し
      // (`replacePendingRow`)、各新行を領域ごとのjobIdへ紐づけ直す。領域が1つの場合は
      // このコールバック自体が発火しない(既存の1枚運用と完全互換)。
      onRegions: (photoJobId, regions, flags: RegionGroupFlags) => {
        const rowId = jobRowRef.current.get(photoJobId);
        if (!rowId || activeJobRef.current.get(rowId) !== photoJobId) return; // 削除済み・無効化済みのjob
        const originalRow = rowsRef.current.find((r) => r.id === rowId);
        const originalSource = retryFilesRef.current.get(rowId);
        // reducer(`replacePendingRow`)が置換を拒否する条件を、Map更新前に確認する
        // (Codexレビュー最終ゲート指摘I6)。行が既に削除された、またはユーザーが
        // 検出中に手修正して`processing:false`になった場合、reducerはno-opになるが、
        // それより前にjob/File/グループのMapを更新してしまうと、存在しない新行への
        // 参照(activeJobRef/jobRowRef)・解放されないFile(retryFilesRef)・孤立した
        // グループ(photoGroupRef)が残り続ける。拒否される場合は何も登録せず、
        // 古いjob・Fileの後始末だけ行う。
        if (!originalRow || !originalRow.processing || !originalSource) {
          invalidateJobForRow(rowId);
          retryFilesRef.current.delete(rowId);
          return;
        }

        invalidateJobForRow(rowId);
        retryFilesRef.current.delete(rowId);

        const newRowIds = regions.map(() => crypto.randomUUID());
        dispatch({
          type: "replacePendingRow",
          placeholderId: rowId,
          newRows: newRowIds.map((id) => ({ id, payerId: originalRow.payerId })),
        });

        regions.forEach((region, i) => {
          const newRowId = newRowIds[i];
          activeJobRef.current.set(newRowId, region.jobId);
          jobRowRef.current.set(region.jobId, newRowId);
          // ambiguous(§16.3安全弁)由来の領域は、再試行時もauto-high禁止を維持できる
          // よう`forceNonAutoHigh`を保存しておく(Codexレビュー最終ゲート指摘C1)。
          retryFilesRef.current.set(newRowId, {
            file: originalSource.file,
            crop: region.crop,
            forceNonAutoHigh: flags.ambiguous,
          });
        });

        photoGroupRef.current.set(photoJobId, {
          file: originalSource.file,
          rowIds: newRowIds,
          ambiguous: flags.ambiguous,
          nearLimit: flags.nearLimit,
        });
      },
      // task-22: 検出パス実行時の実機診断データ。最新の写真ジョブ分だけをrefへ保持する
      // (App stateには含めない=永続化されず、コンポーネントの再レンダーも起こさない)。
      // `resolveActiveRow`(onThumbnail/onPreview/onResultと同じガード)でjobIdが今も
      // 有効な行に紐づくかを検証してから採用する(Codexレビュー指摘: 検証しないと、
      // 検出中に行を削除・キャンセル・月次リセットした後に遅れて届いた古い写真の
      // 診断データで「最新」を誤って上書きしてしまう。月次リセット後はrowsRef自体が
      // 新しい月の行に入れ替わるため、この検証だけで別途明示的なクリアは不要)。
      onDiagnostics: (jobId, diagnostics) => {
        if (!resolveActiveRow(jobId)) return;
        lastDiagnosticsRef.current = diagnostics;
      },
      onThumbnail: (jobId, blob) => {
        const resolved = resolveActiveRow(jobId);
        // 削除済み行、または既に無効化された古いjobへの遅着Blobは表示先が無いので、
        // Object URLすら作らず即終了する(Codexレビュー指摘I1)。
        if (!resolved) return;
        const { rowId, row } = resolved;
        const url = URL.createObjectURL(blob);
        if (row.thumbnailUrl) URL.revokeObjectURL(row.thumbnailUrl); // 置換時は旧URLを解放
        dispatch({ type: "updateRow", id: rowId, patch: { thumbnailUrl: url } });
      },
      // 拡大表示用プレビュー(Codexレビュー最終ゲート指摘I2)。onThumbnailと全く同じ
      // 差し戻し・解放パターンを`previewUrl`側にも適用する。
      onPreview: (jobId, blob) => {
        const resolved = resolveActiveRow(jobId);
        if (!resolved) return;
        const { rowId, row } = resolved;
        const url = URL.createObjectURL(blob);
        if (row.previewUrl) URL.revokeObjectURL(row.previewUrl); // 置換時は旧URLを解放
        dispatch({ type: "updateRow", id: rowId, patch: { previewUrl: url } });
      },
      // OCR結果はapplyOcrResultで反映する。updateRowと違い、ユーザーが既に手修正して
      // processing:falseになった行には適用されない(Codexレビュー指摘C1: 遅延OCR結果に
      // よる手修正の無警告上書き防止)。加えて、jobIdが「この行の現在アクティブなjob」と
      // 一致しない場合(=再試行で置き換えられた古い結果)も無視する。
      onResult: (jobId, patch) => {
        const rowId = jobRowRef.current.get(jobId);
        jobRowRef.current.delete(jobId);
        if (!rowId || activeJobRef.current.get(rowId) !== jobId) return;
        activeJobRef.current.delete(rowId);
        // 結果が実際に適用され、かつ成功(failed以外)した場合のみ再試行用Fileを解放する。
        // stale判定でreturn済みの場合はここへ来ないため、再試行中のFileを誤って
        // 消すことはない。
        releaseRetryFileIfResolved(rowId, patch);
        dispatch({ type: "applyOcrResult", id: rowId, patch });
      },
    });
    queueRef.current = queue;
    return () => {
      queueRef.current = null;
      // アンマウント時、表示中サムネイル・プレビューのObject URLを全解放する
      // (Codexレビュー指摘I1・最終ゲート指摘I2)。
      for (const row of rowsRef.current) {
        if (row.thumbnailUrl) URL.revokeObjectURL(row.thumbnailUrl);
        if (row.previewUrl) URL.revokeObjectURL(row.previewUrl);
      }
      // 新規enqueue拒否→pending破棄→コールバック停止→実行中ジョブの完了待ち、を経てから
      // engineを破棄する(Codexレビュー指摘I2: cancelAll()は未処理分しか止めないため、
      // 実行中のONNXセッションと競合したまま破棄していた)。dispose/destroyそれぞれの
      // rejectを個別にcatchする(`void queue.dispose().finally(() => void engine.destroy())`
      // は`engine.destroy()`のrejectがどこにも捕まらず未処理rejectionになる、という
      // Codexレビュー再指摘M2の回帰防止)。
      void (async () => {
        try {
          await queue.dispose();
        } catch (err) {
          console.error("OCR queue disposal failed:", err);
        }
        try {
          await engine.destroy();
        } catch (err) {
          console.error("OCR engine destruction failed:", err);
        }
      })();
    };
  }, []);

  // 自動保存(画像以外)。失敗はUI表示。people変更(追加/改名/削除)も保存対象なので
  // 依存配列に含める(v1.1で人が永続化データの一部になったため)。
  useEffect(() => {
    dispatch({ type: "setSaveFailed", value: !saveState(toPersisted(state)) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.month, state.rows, state.people]);

  // 上記の自動保存effectはpassiveなため、直前のReact更新の後・このeffectが走る前に
  // ページがリロード/タブ終了されると、その間の最後の変更が保存されないまま失われうる
  // (Codexレビュー指摘I2: coi-serviceworker初回インストール時の自動リロードがこの
  // 窓に重なる可能性がある。リロードでなくとも通常のタブ閉じ・端末ロック等でも同様)。
  // `pagehide`はリロード・タブクローズ・他ページへの遷移のいずれでも同期的に発火する
  // (`beforeunload`と異なりbfcache採用ブラウザでも確実に発火し、`unload`より推奨される)
  // ため、ここで`stateRef`経由の最新stateを同期的に保存し直す保険を掛ける。
  useEffect(() => {
    const handlePageHide = () => {
      saveState(toPersisted(stateRef.current));
    };
    window.addEventListener("pagehide", handlePageHide);
    return () => window.removeEventListener("pagehide", handlePageHide);
  }, []);

  // task-26: アンマウント時、Geminiフォールバック通知の自動消去タイマーを残さない。
  // あわせて、送信中・待機中のGemini送信も止める(画面が無くなった後にAPIキー付きの
  // リクエストを送り続ける理由が無いため)。世代を進めるので、レーンに残った待機中ジョブも
  // 実行開始時の確認で送信せずに終わる。
  useEffect(() => {
    const controllers = geminiAbortControllersRef.current;
    return () => {
      if (geminiNoticeTimeoutRef.current) clearTimeout(geminiNoticeTimeoutRef.current);
      geminiEpochRef.current += 1;
      for (const controller of controllers) controller.abort();
      controllers.clear();
    };
  }, []);

  // v1.3(§16.5、Codexレビュー最終ゲート指摘I7): 正常完了(全領域成功・ambiguous/
  // nearLimitなし)したPhotoGroupの元Fileを解放する。`photoGroupRef`のエントリ自体を
  // 削除することでFile参照を切る(回復導線を表示する理由が無くなったグループを
  // 保持し続ける必要も無い)。30枚取り込み等では、圧縮済みFileだけでも大きな保持に
  // なるため、安全に解放できるグループは都度取り除く。
  useEffect(() => {
    for (const [photoJobId, group] of photoGroupRef.current) {
      const rows = group.rowIds.map((id) => state.rows.find((r) => r.id === id)).filter((r): r is Row => Boolean(r));

      const settled = rows.length === group.rowIds.length && rows.every((r) => !r.processing);
      const failed = rows.some((r) => r.status === "failed");

      if (settled && !failed && !group.ambiguous && !group.nearLimit) {
        photoGroupRef.current.delete(photoJobId);
      }
    }
  }, [state.rows]);

  // 行(rowId)に対して新しい試行(jobId)を発行してenqueueする。以前その行に紐づいて
  // いたjobId(あれば)はここで置き換えられ、以後は「アクティブでない」ため、後から
  // 遅れて届く結果は無視される(Codexレビュー再指摘C1)。
  // v1.3(§16.4): `source.crop`/`source.forceSingle`/`source.forceNonAutoHigh`はそのまま
  // queueへ渡す(通常の新規写真はいずれも未指定)。
  const enqueueForRow = (rowId: string, source: RetrySource) => {
    invalidateJobForRow(rowId); // 前のjob(あれば)の逆引きエントリも解放してから差し替える
    const jobId = crypto.randomUUID();
    activeJobRef.current.set(rowId, jobId);
    jobRowRef.current.set(jobId, rowId);
    queueRef.current?.enqueue(jobId, source.file, {
      crop: source.crop,
      forceSingle: source.forceSingle,
      forceNonAutoHigh: source.forceNonAutoHigh,
    });
  };

  // task-26(Gemini連携)。APIキー・有効フラグの変更をlocalStorageへ即時反映する。
  // 保存失敗(プライベートブラウジング等)は無視する(既存機能に影響しない設定値のため、
  // state.saveFailedのような専用UIは設けない。次回起動時に未設定へ戻るだけ)。
  //
  // 前後の空白はここで確定的にtrimする(Codexレビュー方針: クリップボードからの貼り付けで
  // 末尾に改行・空白が混入すると`x-goog-api-key`ヘッダにそのまま乗り認証エラーになる。
  // APIキーに意味のある空白は含まれないため、保存前にtrimして常に正規化しておく)。
  //
  // 不変条件(Codexレビュー指摘Important#3): APIキーが空になったら`enabled`も必ずfalseへ
  // 戻す。戻さないと「キーを削除した(=オプトアウトの意図)のに、後日新しいキーを
  // 貼り付けた瞬間、再度オンにし直さなくてもGeminiが有効化される」という、
  // オプトインの意図に反する挙動になる。
  //
  // 設定の更新は必ず`applyGeminiSettings`を通す(下記参照)。
  const onGeminiApiKeyChange = (raw: string) => {
    const apiKey = raw.trim();
    const prev = geminiSettingsRef.current;
    applyGeminiSettings({ apiKey, enabled: apiKey !== "" && prev.enabled });
    saveGeminiApiKey(apiKey);
    if (apiKey === "") saveGeminiEnabled(false);
  };
  const onGeminiEnabledChange = (enabled: boolean) => {
    applyGeminiSettings({ ...geminiSettingsRef.current, enabled });
    saveGeminiEnabled(enabled);
  };

  /**
   * Gemini設定を更新する唯一の入口(セキュリティ修正)。state(画面表示用)と
   * `geminiSettingsRef`(非同期ジョブが読む最新値)を同時に更新する。setStateの
   * 関数アップデータではなくrefから次の値を計算するのは、refを再レンダーを待たず
   * 同期的に確定させ、この直後に動くジョブ(同じtick内のpromise継続を含む)にも
   * 確実に新しい設定を見せるため(設定を変更するのはこのハンドラ群だけなので、
   * refの値は常にstateの最新値と一致する)。
   *
   * APIキーの値が変わった、または無効化された場合は、旧設定での送信許可を取り消す
   * (`revokePendingGeminiSends`)。有効化・同じ値の再入力では取り消さない。
   */
  function applyGeminiSettings(next: GeminiSettings): void {
    const prev = geminiSettingsRef.current;
    geminiSettingsRef.current = next;
    setGeminiSettings(next);
    if (prev.apiKey !== next.apiKey || (prev.enabled && !next.enabled)) {
      revokePendingGeminiSends();
    }
  }

  /** 待機中・送信中のGemini送信をすべて取り消す。世代を進めてレーン上の待機中ジョブを
   *  無効にし、送信中のfetch(および503再送待ち)をabortする。止められた行は
   *  `runGeminiForRow`が通知なしで内蔵OCRへ引き継ぐ(行を`processing:true`のまま
   *  固まらせない)。 */
  function revokePendingGeminiSends(): void {
    geminiEpochRef.current += 1;
    for (const controller of geminiAbortControllersRef.current) controller.abort();
    geminiAbortControllersRef.current.clear();
  }

  // task-27セキュリティレビュー指摘(Medium): APIキーは平文でlocalStorageに残り続けるため
  // (無効化トグルはキー自体を消さない、既存の意図的な挙動)、利用者が能動的にキーを消去できる
  // 導線を設ける。画面上のstateは即時クリアし(待機中・送信中のGemini送信もここで止める)、
  // その後にlocalStorageの削除を試行する。削除結果を待たずに画面側を先に止めるのは、
  // 保存領域の成否に関わらず「この画面からはもう旧キーで送信しない」ことを保証するため。
  // 他の設定変更(onGeminiApiKeyChange等)は保存失敗を黙って無視するが、この導線だけは
  // 「キーを消す」こと自体が目的のため例外とする: 削除に失敗(プライベートブラウジング・
  // ストレージ制限等)すると、画面上は消えたように見えるのにキーが保存領域へ残り、次回起動時に
  // loadGeminiSettings()が読み直して復活してしまう。利用者が「消した」と誤認したまま
  // 共有PC等を離れないよう、失敗時だけは明示的に知らせる(新しい月の保存失敗と同じくalert)。
  const onGeminiForgetKey = () => {
    applyGeminiSettings({ apiKey: "", enabled: false });
    if (!forgetGeminiSettings()) {
      window.alert(
        "この画面でのGemini利用は停止しましたが、保存済みのGemini設定(APIキーを含む)をこのブラウザから完全には削除できませんでした。ブラウザのサイトデータを削除してください。",
      );
    }
  };

  /** 6秒後に自動的に消える通知(Codexレビュー方針: 連続フォールバック時に画面を
   *  占有し続けないよう、DiagnosticsCopyButton等の「2秒で消える」パターンより長めに
   *  取りつつも恒久化はしない)。診断情報(HTTPステータス・詳細)があれば末尾に併記し、
   *  読む時間を確保するため15秒表示する。 */
  const showGeminiFallbackNotice = (reason: string, diagnostics: { status?: number; detail?: string } = {}) => {
    if (geminiNoticeTimeoutRef.current) clearTimeout(geminiNoticeTimeoutRef.current);
    const base = GEMINI_FALLBACK_MESSAGES[reason] ?? "Gemini読み取りに失敗したため、内蔵OCRで読み取ります";
    const { status, detail } = diagnostics;
    const shortDetail = detail && detail.length > 120 ? `${detail.slice(0, 120)}…` : detail;
    const parts = [status !== undefined ? `HTTP ${status}` : undefined, shortDetail].filter(Boolean);
    setGeminiNotice(parts.length > 0 ? `${base}(${parts.join(": ")})` : base);
    geminiNoticeTimeoutRef.current = setTimeout(
      () => {
        geminiNoticeTimeoutRef.current = null;
        setGeminiNotice(null);
      },
      detail ? 15000 : 6000,
    );
  };

  /** 行が現在も「Gemini/OCRの結果待ち(processing:true)」かを最新state基準で判定する。
   *  非同期処理(Gemini呼び出し)の完了時、この判定がfalseなら「ユーザーが待機中に
   *  削除・手修正・キャンセルした」ということなので、結果もフォールバックも適用しない
   *  (`resolveActiveRow`と同じ考え方)。 */
  function currentPendingRow(id: string): Row | undefined {
    const row = rowsRef.current.find((r) => r.id === id);
    return row?.processing ? row : undefined;
  }

  /**
   * 写真1枚をGemini経路で処理する(task-26、設計ドキュメント§19)。プレースホルダ行
   * (`id`)は`onFiles`側で既に追加済みの前提。
   *
   * - 画像デコード失敗: 内蔵OCRでも同じFileの再デコードで同じエラーになるだけなので
   *   フォールバックせず、そのままfailed確定する。
   * - Gemini呼び出し失敗(レート制限・通信エラー・解釈不能等): 通知を出し、内蔵OCR
   *   キューへ同じFileを渡す(`enqueueForRow`、既存の失敗時再試行と同じ経路)。
   * - 成功: `replacePendingRow`でプレースホルダを1〜N行(1レシート=1行)へ展開する。
   *   結果は必ず`needs-review`(候補1位=AI回答)にする — 誤読を勝手に確定しない
   *   安全設計を内蔵OCRと同じく維持する。
   *
   * 世代管理(Codexレビュー指摘High): `jobId`がこの行の現在アクティブなjobでなければ
   * (キャンセル→再試行で内蔵OCRへ置き換わった等)、結果もフォールバックも適用しない。
   * `currentPendingRow`(processing:true)だけでは再試行後の行と区別できないため。
   *
   * 送信許可(セキュリティ修正): `epoch`は`chainGeminiJob`で登録した時点の世代。
   * 実行開始時に「世代が変わっていない かつ 最新設定でGeminiが有効」でなければ送信せず、
   * 送信中に取り消された場合も結果を使わずに、通知なしで内蔵OCRへ引き継ぐ。
   * このクロージャは取り込み時点のレンダーのものなので、設定・APIキーは必ず
   * `geminiSettingsRef`から読む(stateの`geminiSettings`は古い値のままでありうる)。
   * 行が既にアクティブでない場合(削除・手修正・キャンセル)は従来どおり何もしない。
   */
  const runGeminiForRow = async (id: string, file: File, jobId: string, epoch: number) => {
    const currentGeminiRow = () => (activeJobRef.current.get(id) === jobId ? currentPendingRow(id) : undefined);
    const isSendStillAllowed = () => geminiEpochRef.current === epoch && isGeminiActive(geminiSettingsRef.current);
    if (!currentGeminiRow()) return;

    // 待機中に無効化・キー削除/変更された: 旧キーで送らず、内蔵OCR(端末内処理なので
    // オプトアウトの意図に反しない)へ引き継ぐ。ユーザー自身の操作であり失敗ではない
    // ため通知は出さない。`enqueueForRow`がこのGemini jobの登録を置き換える。
    if (!isSendStillAllowed()) {
      enqueueForRow(id, { file });
      return;
    }

    let thumbnailBlob: Blob | undefined;
    let previewBlob: Blob | undefined;
    let result: GeminiPhotoJobResult;
    const controller = new AbortController();
    geminiAbortControllersRef.current.add(controller);
    try {
      result = await runGeminiPhotoJob(
        file,
        geminiSettingsRef.current.apiKey,
        {
          onThumbnail: (blob) => {
            thumbnailBlob = blob;
          },
          onPreview: (blob) => {
            previewBlob = blob;
          },
        },
        undefined, // 既定の依存(実Canvas・実fetch)を使う
        controller.signal,
      );
    } catch (err) {
      // runGeminiPhotoJob自体は内部で例外を握りつぶす設計だが、予期しない例外で
      // 行がprocessing:trueのまま固まるのを防ぐための最終防波堤(Codexレビュー方針、
      // queue.ts全体の防御的コーディングと同じ考え方)。
      console.error("Gemini photo job failed unexpectedly:", err);
      if (!currentGeminiRow()) return;
      invalidateJobForRow(id); // アクティブなGemini jobのみ解放する(直前で確認済み)
      // 取り消し済みなら失敗の通知は出さない(下記の`aborted`と同じ扱い)。
      if (isSendStillAllowed()) showGeminiFallbackNotice("http-error");
      enqueueForRow(id, { file });
      return;
    } finally {
      geminiAbortControllersRef.current.delete(controller);
    }

    const pendingRow = currentGeminiRow();
    if (!pendingRow) return; // 待機中に削除・手修正・キャンセル(→再試行)された
    // 以後はこのjobの結果を適用するので登録を解放する。アクティブであることは直前で
    // 確認済みのため、新しいjobの登録を消すことはない(フォールバック時はenqueueForRowが
    // 新しいjobIdを登録し直す)。
    invalidateJobForRow(id);

    // 送信中に取り消された(abortが間に合わず応答が届いた場合を含む)、または中断された:
    // 結果は使わず、通知なしで内蔵OCRへ引き継ぐ。成功応答も捨てるのは、オプトアウト後に
    // Gemini由来の値が一覧へ現れるとユーザーの操作と結果が食い違って見えるため
    // (内蔵OCRで同じ写真を読み直すだけなので取りこぼしは無い)。デコード失敗
    // (`load-error`)は内蔵OCRでも同じ結果になるだけなので、従来どおりfailed確定させる。
    if (
      result.kind !== "load-error" &&
      (!isSendStillAllowed() || (result.kind === "fallback" && result.reason === "aborted"))
    ) {
      enqueueForRow(id, { file });
      return;
    }

    if (result.kind === "load-error") {
      // 再試行不能なfailureKind(unsupported-format/image-too-large/image-decodeは
      // canRetryFailureKindでボタン自体を出さない)なので、大きな元Fileを行削除まで
      // 保持し続ける意味が無い(Codexレビュー指摘Medium#6)。
      retryFilesRef.current.delete(id);
      dispatch({
        type: "applyOcrResult",
        id,
        patch: { amountYen: null, status: "failed", candidates: [], processing: false, failureKind: result.failureKind },
      });
      return;
    }

    if (result.kind === "fallback") {
      showGeminiFallbackNotice(result.reason, { status: result.status, detail: result.detail });
      enqueueForRow(id, { file }); // 内蔵OCRへ自動フォールバック(同じ行id・Fileを再利用)
      return;
    }

    // 成功: 1レシート=1行としてプレースホルダをN行へ展開する。Object URLは
    // 行ごとに独立して発行する(同じURL文字列を複数行で共有すると、1行だけ削除された
    // 際に他行の表示中URLまでrevokeしてしまう事故になるため)。
    //
    // 生成したURLは`createdUrls`へ追跡し、この後(2行目以降のcreateObjectURL・
    // dispatch自体)で例外が起きた場合は全てrevokeしてから再throwする(Codexレビュー
    // 指摘Medium#6: 追跡しないと、途中で例外になった場合に先に作ったURLがrevokeされず
    // リークし、かつ行がprocessing:trueのまま固まる)。dispatch成功後は所有権がRow側へ
    // 移るため追跡をクリアする(以後はonRemove/アンマウント時クリーンアップが管理する)。
    retryFilesRef.current.delete(id);
    const createdUrls: string[] = [];
    const makeUrl = (blob: Blob | undefined): string | undefined => {
      if (!blob) return undefined;
      const url = URL.createObjectURL(blob);
      createdUrls.push(url);
      return url;
    };
    try {
      const newRowIds = result.totals.map(() => crypto.randomUUID());
      dispatch({
        type: "replacePendingRow",
        placeholderId: id,
        newRows: newRowIds.map((newId, i) => ({
          id: newId,
          payerId: pendingRow.payerId,
          amountYen: result.totals[i],
          status: "needs-review" as const,
          candidates: [result.totals[i]],
          processing: false,
          thumbnailUrl: makeUrl(thumbnailBlob),
          previewUrl: makeUrl(previewBlob),
        })),
      });
      createdUrls.length = 0; // 所有権をRow側へ移した
    } finally {
      for (const url of createdUrls) URL.revokeObjectURL(url);
    }
  };

  /** Gemini呼び出しを1件ずつ直列実行するための単純なpromiseチェーン(`src/ocr/queue.ts`の
   *  `runExclusive`と同じ考え方)。前段のジョブが例外で終わっても後続は必ず実行される。 */
  function chainGeminiJob(id: string, file: File): void {
    // 内蔵OCR(`enqueueForRow`)と同じく行に新しいjobIdを発行して登録し、キャンセル・
    // 再試行で置き換えられた古いGemini jobの結果を無視できるようにする。
    invalidateJobForRow(id);
    const jobId = crypto.randomUUID();
    activeJobRef.current.set(id, jobId);
    jobRowRef.current.set(jobId, id);
    // 登録時点の送信許可の世代を捕捉する(実行開始時に照合し、待機中に無効化・キー
    // 削除/変更されていれば送信しない。`runGeminiForRow`参照)。
    const epoch = geminiEpochRef.current;
    const previous = geminiLaneRef.current;
    const job = previous.then(
      () => runGeminiForRow(id, file, jobId, epoch),
      () => runGeminiForRow(id, file, jobId, epoch),
    );
    geminiLaneRef.current = job.then(
      () => undefined,
      (err) => {
        console.error("Gemini job failed unexpectedly:", err);
      },
    );
  }

  const onFiles = (payerId: string, files: File[]) => {
    const rows: Row[] = [];
    const geminiJobs: Array<{ id: string; file: File }> = [];
    // task-26: キー設定済み&有効時のみGemini経路を使う(未設定なら従来通り内蔵OCR)。
    // バッチ全体で1回だけ判定する(1枚ごとに設定が変わることはない)。
    // 送信側(`runGeminiForRow`)と同じく最新設定のref基準で判定する。
    const useGemini = isGeminiActive(geminiSettingsRef.current);
    const labelFor = nextReceiptLabel(state.rows);
    let offset = 1;
    for (const file of files) {
      const key = `${file.name}:${file.size}:${file.lastModified}`;
      if (seenFiles.current.has(key) && !window.confirm(`「${file.name}」は追加済みのようです。もう一度追加しますか?`)) {
        continue;
      }
      seenFiles.current.add(key);
      const id = crypto.randomUUID();
      // 印字アニメーションのstagger(設計ドキュメント§15.5)は「このバッチ内で今まで
      // 追加した行数」を基準にする(Codexレビュー v1.2再指摘I5)。極端に長いバッチで
      // 遅延が積み上がらないよう最大10件分(600ms)でキャップする。
      printDelayByIdRef.current.set(id, Math.min(rows.length, 9) * 60);
      rows.push({
        id,
        payerId,
        amountYen: null,
        label: labelFor(offset++),
        status: "failed",
        source: "ocr",
        candidates: [],
        // フル画像のObject URLはここでは作らない(Codexレビュー指摘I1)。
        // サムネイルはOCR/Geminiいずれの経路でも処理済み縮小canvasから生成する。
        processing: true,
      });
      // Gemini経路が呼び出し失敗した場合も内蔵OCRへ同じFileでフォールバックするため、
      // 経路によらず常にretryFilesRefへ登録しておく。
      retryFilesRef.current.set(id, { file });
      if (useGemini) {
        geminiJobs.push({ id, file });
      } else {
        enqueueForRow(id, { file });
      }
    }
    if (rows.length > 0) dispatch({ type: "addRows", rows });
    // task-26: Gemini呼び出しは1件ずつ直列実行する(無料枠のレート制限対策、
    // `chainGeminiJob`参照)。プレースホルダ行は上のaddRowsで既に全件表示済みなので、
    // ここでは順次処理を予約するだけでよい。
    for (const job of geminiJobs) chainGeminiJob(job.id, job.file);
  };

  // 「テキストを貼り付けて追加」(task-25、設計ドキュメント§18)。iPhone Live Text由来の
  // テキストは、写真を経由するOCRキューと違って抽出が同期的(box座標もFileも不要な
  // 純粋関数`extractTotalFromText`)なので、onFilesのような「processing:trueの
  // プレースホルダ行→非同期結果反映」の2段階を経ず、その場で最終状態の行を1件追加する。
  // File自体を保持しないため`retryFilesRef`には登録しない(サムネイルもない
  // =`row.source`は既存の"ocr"のまま、貼り付け由来の識別はどこにも必要ないため
  // 追加のフィールドは持たせない)。抽出に失敗した(status:"failed")場合も、
  // 既存の「金額を入力」導線(ReceiptRowの金額ボタンは常に編集可能)がそのまま
  // 手入力の受け皿になる。
  const onAddFromText = (payerId: string, text: string) => {
    const result = extractTotalFromText(text);
    const label = nextReceiptLabel(state.rows)(1);
    const row: Row = {
      id: crypto.randomUUID(),
      payerId,
      amountYen: result.amountYen,
      label,
      status: result.status,
      source: "ocr",
      candidates: result.candidates,
    };
    dispatch({ type: "addRows", rows: [row] });
  };

  const onRemove = (id: string) => {
    const row = state.rows.find((r) => r.id === id);
    if (row?.thumbnailUrl) URL.revokeObjectURL(row.thumbnailUrl);
    if (row?.previewUrl) URL.revokeObjectURL(row.previewUrl);
    retryFilesRef.current.delete(id);
    printDelayByIdRef.current.delete(id);
    invalidateJobForRow(id);
    // v1.3(§16.5): この行が属していた写真グループから除外する。グループが空になったら
    // グループごと消す(非永続管理、photoIdはRowに持たせない)。
    for (const [photoJobId, group] of photoGroupRef.current) {
      if (!group.rowIds.includes(id)) continue;
      const rowIds = group.rowIds.filter((rid) => rid !== id);
      if (rowIds.length === 0) photoGroupRef.current.delete(photoJobId);
      else photoGroupRef.current.set(photoJobId, { ...group, rowIds });
      break;
    }
    dispatch({ type: "removeRow", id });
  };

  // 失敗行の再試行(Codexレビュー指摘I8)。Appが保持しているRetrySourceで再enqueueする
  // (v1.3 §16.4: `crop`があれば同じ領域だけを元解像度から再クロップする)。
  const onRetry = (id: string) => {
    const source = retryFilesRef.current.get(id);
    if (!source) return;
    dispatch({ type: "updateRow", id, patch: { processing: true, status: "failed" } });
    enqueueForRow(id, source);
  };

  // モデル初期化失敗時の一括リトライ。現在failedかつFileを保持している行をまとめて再試行する。
  const onRetryModelError = () => {
    for (const row of state.rows) {
      if (row.status === "failed" && !row.processing && retryFilesRef.current.has(row.id)) {
        onRetry(row.id);
      }
    }
  };

  // 一括キャンセル(Codexレビュー再指摘I2)。`queue.cancelAll()`はキュー内の未処理
  // (pending)分しか止められず、実行中(itemInFlight)の1件はONNX推論を実際には
  // 中断できない。そのため実行中かどうかに関わらず、現在processing中の行はここで
  // 即座に論理キャンセル(failed/processing:false)し、activeJobを無効化して以後
  // 届く結果を無視できるようにする。`queue.cancelAll()`はpending分の実処理(無駄な
  // recognize呼び出し)を止めるために引き続き呼ぶ。
  const onCancelAll = () => {
    for (const row of state.rows) {
      if (row.processing) {
        invalidateJobForRow(row.id);
        dispatch({
          type: "updateRow",
          id: row.id,
          patch: { processing: false, status: "failed", amountYen: null, candidates: [] },
        });
      }
    }
    queueRef.current?.cancelAll();
  };

  // 「新しい月を始める」(設計ドキュメント§4・§5.5)。確認ダイアログで現在の集計を
  // 提示してから、表示中サムネイルのObject URLを全解放し、再試行用File(retryFilesRef)・
  // 重複検出用Set(seenFiles)をクリアし、新しい(空の)月の状態へ切り替える(Task 9レポートで
  // 予告済みの統合ポイント)。onRemove/アンマウント時クリーンアップと同様のURL解放パターンを
  // 流用する。
  //
  // 旧実装は`clearState()`(localStorage.removeItem)を先に呼び、成功後に
  // dispatch({type:"clearMonth"})→自動保存effectのsaveState()という2段階で永続化していた。
  // この間(削除成功〜次の保存完了)に容量超過・SecurityError等でsaveStateが失敗する、
  // effect実行前にタブ終了・クラッシュする、dispatch後だが保存完了前にリロードする、
  // といった事態が起きると、旧月のデータだけでなく月をまたいで維持するはずの`people`まで
  // 失われる(Codexレビュー指摘I1)。
  // 「削除してから保存」ではなく、新しい空状態を`reducer`であらかじめ計算し、同じ
  // localStorageキーへ`saveState()`一発で原子的に上書きする。保存に失敗した場合は
  // 何も変更せず(旧状態のlocalStorageがそのまま残る)アラートするだけで中断する。
  const onNewMonth = () => {
    const t = computeTotals(state.people, state.rows);
    const totalsText = t.totals.map((p) => `${p.name} ${yen(p.amountYen)}円`).join(" / ");
    const ok = window.confirm(`${state.month} のデータ(${totalsText})を消去して新しい月を始めますか?`);
    if (!ok) return;

    const nextState = reducer(state, { type: "clearMonth", month: currentMonth() });
    if (!saveState(toPersisted(nextState))) {
      window.alert("新しい月の状態を保存できませんでした。時間をおいて再試行してください。");
      return; // 保存失敗時は何もクリーンアップしない。旧状態のlocalStorage・画面表示ともに残る。
    }

    // ここから先は永続化済みなので、pending中のOCRジョブ破棄・Object URL解放・
    // 再試行/重複検出用ステートのクリアを行ってからdispatchする。
    // `queue.cancelAll()`を呼ばないと、月次リセット後も旧月の画像がバックグラウンドで
    // OCR処理され続け、新しい月に追加した画像の処理がその後ろに並んでしまう
    // (Codexレビュー指摘。行自体は既に無くなるため結果が反映されて実害が出ることはないが、
    // 無駄な処理・待ち時間を発生させる)。
    queueRef.current?.cancelAll();
    for (const r of state.rows) {
      if (r.thumbnailUrl) URL.revokeObjectURL(r.thumbnailUrl);
      if (r.previewUrl) URL.revokeObjectURL(r.previewUrl);
    }
    retryFilesRef.current.clear();
    printDelayByIdRef.current.clear();
    photoGroupRef.current.clear();
    seenFiles.current.clear();
    dispatch({ type: "hydrate", state: nextState });
  };

  // v1.3(§16.5): グループ内に失敗行がある・領域判定が曖昧(ambiguous)・領域数が
  // 上限付近(nearLimit)の場合のみ、そのグループの最後の行の直後に回復導線
  // (2ボタン)を表示する。手動の矩形編集・分割/結合UIは作らない(仕様通り)。
  //
  // `hasFailed`は`status==="failed"`かつ`processing:false`(=OCRが完了して確定的に
  // 失敗した)行に限定する(Codexレビュー最終ゲート指摘M1)。展開直後の全領域は
  // 一時的に`status:"failed", processing:true`になるため、これを含めてしまうと
  // 正常な複数写真でもOCR中から誤って回復ボタンが表示されてしまう。
  function findRecoveryGroupForRow(rowId: string): { photoJobId: string; group: PhotoGroup } | null {
    for (const [photoJobId, group] of photoGroupRef.current) {
      if (group.rowIds.length === 0 || group.rowIds[group.rowIds.length - 1] !== rowId) continue;
      const hasFailed = group.rowIds.some((id) => {
        const row = state.rows.find((r) => r.id === id);
        return row?.status === "failed" && !row.processing;
      });
      if (group.ambiguous || group.nearLimit || hasFailed) return { photoJobId, group };
      return null;
    }
    return null;
  }

  /** §16.5「写真全体を1枚として読み直す」: 1枚を誤って2分割した場合の回復。
   *  グループの行を全て削除し、同じFileを検出スキップ(forceSingle)で読み直す新しい行を追加する。 */
  const onRereadWholePhoto = (photoJobId: string) => {
    const group = photoGroupRef.current.get(photoJobId);
    if (!group) return;
    const payerId = state.rows.find((r) => group.rowIds.includes(r.id))?.payerId ?? state.people[0]?.id;
    for (const rowId of group.rowIds) onRemove(rowId);
    photoGroupRef.current.delete(photoJobId);
    if (!payerId) return;

    const remainingRows = state.rows.filter((r) => !group.rowIds.includes(r.id));
    const id = crypto.randomUUID();
    const label = nextReceiptLabel(remainingRows)(1);
    dispatch({
      type: "addRows",
      rows: [{ id, payerId, amountYen: null, label, status: "failed", source: "ocr", candidates: [], processing: true }],
    });
    // 再試行用に保存するRetrySourceにも`forceSingle:true`を含める(Codexレビュー
    // 最終ゲート指摘I5)。含めないと、この読み直し自体が失敗した後に通常の
    // 「再試行」ボタンを押した際、通常の検出経路へ戻ってしまい再び誤分割されうる。
    const retrySource: RetrySource = { file: group.file, forceSingle: true };
    retryFilesRef.current.set(id, retrySource);
    enqueueForRow(id, retrySource);
  };

  /** §16.5「削除して撮り直す」: 2枚を1領域に誤結合した場合の回復。グループの行を全て削除するのみ。 */
  const onDeleteGroup = (photoJobId: string) => {
    const group = photoGroupRef.current.get(photoJobId);
    if (!group) return;
    for (const rowId of group.rowIds) onRemove(rowId);
    photoGroupRef.current.delete(photoJobId);
  };

  const hasPendingWork = state.rows.some((r) => r.processing);
  // OCR完了後にneeds-review/failed行が残っている場合、ステータス領域(aria-live)に
  // 「金額確認待ち N件」を表示する(Codexレビュー最終ゲート指摘Minor#3・設計ドキュメント
  // §5.2)。固定パネル側の「⚠ 未確認 N件」(SummaryPanel)は常時表示の非ライブ領域だが、
  // こちらはOCR完了の一連の流れ(準備中→処理中→…)の続きとしてライブ領域で通知する。
  const reviewPendingCount = computeTotals(state.people, state.rows).unconfirmed;
  const ocrStatusText = !hasPendingWork && reviewPendingCount > 0
    ? `金額確認待ち ${reviewPendingCount}件`
    : ocrEvent?.kind === "preparing"
      ? "モデル準備中…"
      : ocrEvent?.kind === "processing"
        ? `画像 ${ocrEvent.current}/${ocrEvent.total} 処理中…`
        // v1.3(§16.4): パス1(検出)完了時、写真単位で「◯枚のレシートを見つけました」を
        // 通知する(aria-live、既存のocr-statusと同じ領域を使う)。
        : ocrEvent?.kind === "regionsFound"
          ? `この写真から${ocrEvent.count}枚のレシートを見つけました`
          : ocrEvent?.kind === "regionProcessing"
            ? `${ocrEvent.current}/${ocrEvent.total}枚目を読取中…`
            : ocrEvent?.kind === "complete" && ocrEvent.total > 0
              ? `完了 (${ocrEvent.done}/${ocrEvent.total})`
              : "";

  return (
    // 集計パネル(.summary-panel、画面下部固定)は<main>の中・`.receipt-paper`の外に置く
    // (Codexレビュー v1.2再指摘I4)。以前のリビジョンでは集計パネルを<main>の外(body直下側)
    // まで出していたが、これだと主要機能である集計・月切替がスクリーンリーダーの
    // 「mainへ移動」ランドマークから外れ、主要コンテンツのランドマークが分断されてしまう。
    // 固定位置決めを安全にするために必要なのは、ジグザグのミシン目エッジ(clip-path)を持つ
    // `.receipt-paper`の外へ出すことだけであり、<main>自体には固定包含ブロックを変える
    // スタイル(transform/filter/perspective/contain/backdrop-filter等)は無いため、
    // <main>の子であること自体は`position:fixed`の基準に影響しない。
    <main>
      {/* 「紙」本体(設計ドキュメント§15.2)。 */}
      <div className="receipt-paper">
        {/* レシートの店名ヘッダー様式(設計ドキュメント§17.4): モノスペース・中央寄せ・
            字間広めのみで品を出す(「＊ ＊ ＊」装飾は廃止)。 */}
        <header className="receipt-header">
          <h1>レシート清算スキャナー <span className="month">{state.month}</span></h1>
        </header>
        {/* task-26(Gemini連携、設計ドキュメント§19): オプトインのAI読み取り設定。
            v1.4デザインに調和する控えめな歯車ボタンの奥に置く(既定は折りたたみ)。 */}
        <GeminiSettingsPanel
          settings={geminiSettings}
          onApiKeyChange={onGeminiApiKeyChange}
          onEnabledChange={onGeminiEnabledChange}
          onForgetKey={onGeminiForgetKey}
        />
        <PeopleManager
          people={state.people}
          rows={state.rows}
          onAdd={() => dispatch({ type: "addPerson" })}
          onRename={(id, name) => dispatch({ type: "renamePerson", id, name })}
          onRemove={(id) => dispatch({ type: "removePerson", id })}
        />
        <AddReceiptButtons people={state.people} onFiles={onFiles} onAddFromText={onAddFromText} />
        {/* 撮り方ヒント(調査結論: `.superpowers/sdd/ocr-investigation.md`。占有率(レシートが
            画面に占める割合=実効解像度)が失敗の最も支配的な単独要因、傾きは副次要因。
            取り込みボタン群の直下に常時表示する装飾的な案内文で、機能には影響しない。 */}
        <p className="capture-hint">
          レシートを画面いっぱい・まっすぐ・ピントを合わせて撮ると読み取り精度が上がります。複数枚まとめて撮る場合は間隔を空けて並べてください。
        </p>

        {/* セクション区切り(設計ドキュメント§17.6): 破線・ハサミ演出は廃止し、
            低アルファのヘアライン1本にする(装飾のみ・aria-hidden)。 */}
        <div className="section-divider" aria-hidden="true" />

        {ocrEvent?.kind === "model-error" ? (
          <div role="alert" className="error ocr-model-error">
            <p>{ocrEvent.message}</p>
            <button type="button" onClick={onRetryModelError}>再試行</button>
          </div>
        ) : (
          <p role="status" aria-live="polite" aria-atomic="true" className="ocr-status">
            {ocrStatusText}
          </p>
        )}
        {hasPendingWork && (
          <button type="button" className="cancel-all" onClick={onCancelAll}>すべてキャンセル</button>
        )}

        {state.saveFailed && <p role="alert" className="error">自動保存できません(端末の空き容量を確認してください)</p>}
        {/* task-26: Gemini呼び出し失敗→内蔵OCRへの自動フォールバック通知(一定時間後に自動的に消える)。 */}
        {geminiNotice && (
          <p role="alert" className="error gemini-fallback-notice">
            {geminiNotice}
          </p>
        )}
        <ul className="receipt-list">
          {state.rows.flatMap((row, index) => {
            const elements = [
              <ReceiptRow
                key={row.id}
                row={row}
                people={state.people}
                rowNumber={index + 1}
                printDelayMs={printDelayByIdRef.current.get(row.id) ?? 0}
                canRetry={retryFilesRef.current.has(row.id)}
                onPatch={(id: string, patch: RowPatch) => {
                  releaseRetryFileIfResolved(id, patch);
                  dispatch({ type: "updateRow", id, patch });
                }}
                onRemove={onRemove}
                onRetry={onRetry}
              />,
            ];
            // v1.3(§16.5): グループ内に失敗行がある・領域判定が曖昧・領域数が上限付近の
            // 場合のみ、そのグループの最後の行の直後に回復導線(2ボタン)を表示する。
            const recovery = findRecoveryGroupForRow(row.id);
            if (recovery) {
              elements.push(
                <li key={`${row.id}-recovery`} className="region-group-recovery">
                  <p>この写真の読み取りに問題があるかもしれません</p>
                  <button type="button" onClick={() => onRereadWholePhoto(recovery.photoJobId)}>
                    写真全体を1枚として読み直す
                  </button>
                  <button type="button" onClick={() => onDeleteGroup(recovery.photoJobId)}>
                    削除して撮り直す
                  </button>
                  {/* task-22: この写真の検出パス診断データ(画像・認識テキストは含まない)を
                      クリップボードへコピーする。実機での誤分割調査用の回収導線。 */}
                  <DiagnosticsCopyButton getDiagnostics={() => lastDiagnosticsRef.current} />
                </li>,
              );
            }
            return elements;
          })}
        </ul>
        <div className="section-divider" aria-hidden="true" />
        <ManualEntryForm people={state.people} onAdd={(row) => dispatch({ type: "addRows", rows: [row] })} />
      </div>
      <SummaryPanel state={state} onNewMonth={onNewMonth} getDiagnostics={() => lastDiagnosticsRef.current} />
    </main>
  );
}
