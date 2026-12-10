// Gọi AI để dịch / gợi ý trả lời bằng Groq hoặc Google Gemini thay cho Claude (Anthropic), cho người không có key Anthropic.
// Groq có API tương thích kiểu OpenAI (chat completions), dùng chung key Groq đã nhập để nhận giọng nói.
// Trả về một "stream" có .on('text', cb), .finalMessage() và .abort(), giống hình dạng stream của @anthropic-ai/sdk,
// để ai.js dùng chung một cách gọi cho cả hai nhà cung cấp.
// Google Gemini cũng có API tương thích kiểu OpenAI (gói miễn phí lấy key ở aistudio.google.com), dùng chung bộ đọc này.
const PROVIDERS = {
  groq: { name: 'Groq', url: 'https://api.groq.com/openai/v1/chat/completions', models: 'console.groq.com/docs/models', extra: { temperature: 0.4 } },
  // reasoning_effort 'low': Gemini mặc định "suy nghĩ" trước khi trả lời, làm chậm chữ đầu; 'low' có ở mọi bản Gemini có suy nghĩ
  gemini: { name: 'Gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', models: 'ai.google.dev/gemini-api/docs/models', extra: { reasoning_effort: 'low' } },
};

function sysText(system) {
  if (typeof system === 'string') return system;
  return (system || []).map((b) => b.text || '').join('\n\n');
}

function chatStream(kind, { apiKey, model, system, user, maxTokens }) {
  const P = PROVIDERS[kind];
  const controller = new AbortController();
  const listeners = [];
  const api = {
    on(evt, cb) {
      if (evt === 'text') listeners.push(cb);
      return api;
    },
    abort() {
      try {
        controller.abort();
      } catch {}
    },
  };
  const promise = (async () => {
    let usage = null;
    let finish = null;
    try {
      const res = await fetch(P.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: maxTokens,
          ...P.extra,
          messages: [
            { role: 'system', content: sysText(system) },
            { role: 'user', content: user },
          ],
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        let detail = await res.text().catch(() => '');
        try {
          const j = JSON.parse(detail);
          detail = (Array.isArray(j) ? j[0] : j)?.error?.message || detail; // Gemini trả lỗi dạng mảng
        } catch {}
        const why =
          res.status === 401 || res.status === 403 || /api key/i.test(detail) // Gemini báo sai key bằng 400
            ? `${P.name} API key không hợp lệ hoặc không có quyền.`
            : res.status === 404 || /model.*not found|not found.*model/i.test(detail)
              ? `${P.name} không tìm thấy model "${model}", kiểm tra tên model trong Cài đặt (xem danh sách ở ${P.models}).`
              : res.status === 429
                ? `${P.name} hết hạn mức miễn phí, chờ một lúc rồi thử lại.`
                : `${P.name} lỗi ${res.status}: ${String(detail).slice(0, 160)}`;
        const e = new Error(why);
        e.status = res.status; // ai.js quotaLike(): 429/5xx thì chế độ Tự động chuyển sang AI kế tiếp
        throw e;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split('\n')) {
            const m = /^data:\s*(.*)$/.exec(line);
            if (!m || m[1] === '[DONE]') continue;
            let obj;
            try {
              obj = JSON.parse(m[1]);
            } catch {
              continue;
            }
            const delta = obj.choices?.[0]?.delta?.content;
            if (delta) listeners.forEach((cb) => cb(delta));
            if (obj.choices?.[0]?.finish_reason) finish = obj.choices[0].finish_reason;
            if (obj.usage) usage = obj.usage;
          }
        }
      }
    } catch (err) {
      if (controller.signal.aborted) return { usage: null, stop_reason: 'aborted' };
      throw err;
    }
    return {
      usage: usage ? { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0 } : null,
      stop_reason: finish === 'content_filter' ? 'refusal' : 'end_turn',
    };
  })();
  api.finalMessage = () => promise;
  return api;
}

const groqChatStream = (o) => chatStream('groq', o);
const geminiChatStream = (o) => chatStream('gemini', o);

module.exports = { groqChatStream, geminiChatStream, sysText };
