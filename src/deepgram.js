// Kết nối streaming tới Deepgram để chuyển giọng nói tiếng Anh thành chữ theo thời gian thực.
// Âm thanh nhận vào: PCM 16-bit, mono, 16 kHz.
const WebSocket = require('ws');
const { EventEmitter } = require('events');

class DeepgramStream extends EventEmitter {
  constructor({ apiKey, language = 'en', keyterms = [] }) {
    super();
    this.keyterms = keyterms;
    this.apiKey = apiKey;
    this.language = language;
    this.ws = null;
    this.buffer = []; // các đoạn is_final của câu đang nói
    this.closedByUser = false;
    this.keepAlive = null;
    this.lastAudioAt = 0;
  }

  url() {
    const params = new URLSearchParams({
      model: 'nova-3',
      language: this.language,
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '1',
      interim_results: 'true',
      smart_format: 'true',
      punctuate: 'true',
      endpointing: '400',
      utterance_end_ms: '1200',
      vad_events: 'true',
    });
    for (const k of this.keyterms.slice(0, 50)) params.append('keyterm', k);
    return `wss://api.deepgram.com/v1/listen?${params}`;
  }

  connect() {
    this.closedByUser = false;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url(), {
        headers: { Authorization: `Token ${this.apiKey}` },
      });
      this.ws = ws;
      let opened = false;

      ws.on('open', () => {
        opened = true;
        this.emit('status', 'listening');
        this.keepAlive = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN && Date.now() - this.lastAudioAt > 5000) {
            ws.send(JSON.stringify({ type: 'KeepAlive' }));
          }
        }, 5000);
        resolve();
      });

      ws.on('unexpected-response', (_req, res) => {
        const msg =
          res.statusCode === 401
            ? 'Deepgram từ chối API key (401). Kiểm tra lại key trong Cài đặt.'
            : `Deepgram lỗi kết nối (HTTP ${res.statusCode}).`;
        this.emit('error', msg);
        if (!opened) reject(new Error(msg));
      });

      ws.on('error', (err) => {
        if (!opened) reject(new Error('Không kết nối được Deepgram: ' + err.message));
        else this.emit('error', 'Deepgram: ' + err.message);
      });

      ws.on('message', (raw) => this.onMessage(raw));

      ws.on('close', () => {
        clearInterval(this.keepAlive);
        this.flush();
        if (!this.closedByUser && opened) {
          // Mất kết nối giữa chừng: tự nối lại
          this.emit('status', 'reconnecting');
          setTimeout(() => {
            if (!this.closedByUser) this.connect().catch((e) => this.emit('error', e.message));
          }, 1500);
        }
      });
    });
  }

  onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type === 'Results') {
      const text = msg.channel?.alternatives?.[0]?.transcript || '';
      if (msg.is_final) {
        if (text) this.buffer.push(text);
        this.emit('interim', this.buffer.join(' '));
        if (msg.speech_final) this.flush();
      } else {
        this.emit('interim', [...this.buffer, text].filter(Boolean).join(' '));
      }
    } else if (msg.type === 'UtteranceEnd') {
      this.flush();
    }
  }

  flush() {
    const text = this.buffer.join(' ').trim();
    this.buffer = [];
    if (text) {
      this.emit('interim', '');
      this.emit('utterance', text);
    }
  }

  sendAudio(buf) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.lastAudioAt = Date.now();
      this.ws.send(buf);
    }
  }

  close() {
    this.closedByUser = true;
    clearInterval(this.keepAlive);
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'CloseStream' }));
        }
        this.ws.close();
      } catch {}
    }
    this.flush();
  }
}

module.exports = { DeepgramStream };
