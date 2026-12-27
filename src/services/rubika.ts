import { config } from '../config';
import type { PlatformResult } from '../types';

export class RubikaService {
  private baseUrl = 'https://botapi.rubika.ir/v3/';
  private chatGuidCache = new Map<string, string>();

  private get token(): string {
    return config.settings.rubika_bot_token.trim();
  }

  public isEnabled(): boolean {
    return config.settings.enable_rubika;
  }

  public isConfigured(): boolean {
    return Boolean(this.token);
  }

  private getApiUrl(method: string): string {
    return `${this.baseUrl}${this.token}/${method}`;
  }

  private async resolveChatGuid(targetChannel: string): Promise<string | null> {
    const key = targetChannel.trim();
    if (this.chatGuidCache.has(key)) {
      return this.chatGuidCache.get(key)!;
    }
    const candidates = [key, key.startsWith('@') ? key.slice(1) : `@${key}`];
    for (const candidate of candidates) {
      try {
        const res = await fetch(this.getApiUrl('getChat'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: candidate }),
          signal: AbortSignal.timeout(10000)
        });
        const data = (await res.json()) as any;
        const guid = data?.data?.chat?.chat_id;
        if (res.ok && data?.status === 'OK' && typeof guid === 'string' && guid.length > 0) {
          this.chatGuidCache.set(key, guid);
          return guid;
        }
      } catch {}
    }
    return null;
  }

  public async testConnection(): Promise<PlatformResult> {
    if (!this.token) {
      return { success: false, platform: 'rubika', error: 'توکن ربات روبیکا وارد نشده است.' };
    }

    try {
      const url = this.getApiUrl('getMe');
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(25000)
      });
      const data = await res.json() as any;

      if (res.ok && data?.status === 'OK') {
        const botName = data.data?.bot?.bot_title || 'Rubika Bot';
        return {
          success: true,
          platform: 'rubika',
          message_id: botName
        };
      }
      return {
        success: false,
        platform: 'rubika',
        error: data?.dev_message || `HTTP ${res.status}`
      };
    } catch (err: any) {
      return { success: false, platform: 'rubika', error: `خطا در ارتباط با روبیکا: ${err.message}` };
    }
  }

  public async sendText(text: string, targetChannel: string): Promise<PlatformResult> {
    if (!this.isEnabled()) return { success: false, platform: 'rubika', error: 'ارسال به روبیکا غیرفعال است.' };
    if (!this.isConfigured()) return { success: false, platform: 'rubika', error: 'توکن روبیکا تنظیم نشده است.' };
    if (!targetChannel) return { success: false, platform: 'rubika', error: 'کانال مقصد روبیکا مشخص نشده است.' };

    try {
      const url = this.getApiUrl('sendMessage');
      let res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: targetChannel,
          text
        }),
        signal: AbortSignal.timeout(30000)
      });
      let data = await res.json() as any;

      // Fallback: If chat_id is not valid, try alternate format (with/without @) and resolved chat GUID
      if (data?.dev_message?.includes('chat_id is not valid') || data?.status === 'ERROR_GENERIC' || data?.status === 'INVALID_INPUT') {
        const altChatId = targetChannel.startsWith('@') ? targetChannel.replace(/^@/, '') : `@${targetChannel}`;
        const guid = await this.resolveChatGuid(targetChannel);
        const fallbacks = [altChatId, ...(guid ? [guid] : [])];
        for (const candidateId of fallbacks) {
          try {
            const altRes = await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: candidateId, text }),
              signal: AbortSignal.timeout(20000)
            });
            const altData = await altRes.json() as any;
            if (altRes.ok && altData?.status === 'OK') {
              res = altRes;
              data = altData;
              break;
            }
          } catch {}
        }
      }

      if (res.ok && data?.status === 'OK') {
        return {
          success: true,
          platform: 'rubika',
          channel: targetChannel,
          message_id: data.data?.message_id
        };
      }
      return {
        success: false,
        platform: 'rubika',
        channel: targetChannel,
        error: `پاسخ روبیکا: ${data?.dev_message || data?.status || res.status}`
      };
    } catch (err: any) {
      return {
        success: false,
        platform: 'rubika',
        channel: targetChannel,
        error: `خطا در ارسال پیام به روبیکا: ${err.message}`
      };
    }
  }

  /**
   * Requests a fresh upload_url slot and uploads the file once.
   * Rubika's Bot File Gateway (messengerg2f1.rubika.ir) load-balances across internal storage DCs,
   * some of which intermittently return {"status":"SERVER_ERROR"}; each call acquires a fresh DC slot.
   */
  private async trySingleUploadSlot(params: {
    rubType: string;
    rawBytes: Uint8Array;
    mimeType: string;
    safeFileName: string;
    abortSignal: AbortSignal;
  }): Promise<string> {
    const { rubType, rawBytes, mimeType, safeFileName, abortSignal } = params;

    const reqSignal = AbortSignal.any([abortSignal, AbortSignal.timeout(15000)]);
    const reqRes = await fetch(this.getApiUrl('requestSendFile'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: rubType }),
      signal: reqSignal
    });
    const reqData = (await reqRes.json()) as any;

    if (!reqRes.ok || reqData?.status !== 'OK' || !reqData.data?.upload_url) {
      throw new Error(`درخواست آپلود فایل در روبیکا ناموفق بود: ${reqData?.dev_message || reqData?.status || reqRes.status}`);
    }

    const uploadUrl: string = reqData.data.upload_url;
    const form = new FormData();
    const blob = new Blob([rawBytes], { type: mimeType });
    form.append('file', blob, safeFileName);

    const upSignal = AbortSignal.any([abortSignal, AbortSignal.timeout(60000)]);
    const upRes = await fetch(uploadUrl, {
      method: 'POST',
      body: form,
      signal: upSignal
    });
    const upText = await upRes.text();
    let upData: any = {};
    try {
      upData = JSON.parse(upText);
    } catch {
      upData = { dev_message: upText.slice(0, 200) };
    }

    if (!upRes.ok || upData?.status !== 'OK' || !upData.data?.file_id) {
      throw new Error(`آپلود فایل در سرور مدیا روبیکا ناموفق بود: ${upData?.dev_message || upData?.status || upRes.status}`);
    }

    return String(upData.data.file_id);
  }

  /**
   * Uploads media to Rubika using staggered hedged upload slots so degraded Rubika storage DCs
   * returning SERVER_ERROR are bypassed automatically without creating duplicate channel messages.
   */
  private async uploadWithHedging(params: {
    rubType: string;
    rawBytes: Uint8Array;
    mimeType: string;
    safeFileName: string;
  }): Promise<string> {
    const { rubType, rawBytes, mimeType, safeFileName } = params;
    // Use 3 staggered slots per wave for normal files (<5MB), 2 for larger files to conserve bandwidth
    const concurrency = rawBytes.byteLength <= 5 * 1024 * 1024 ? 3 : 2;
    const staggerMs = 1200;
    const maxWaves = 3;
    let lastError = 'آپلود فایل در سرور مدیا روبیکا ناموفق بود: SERVER_ERROR';

    for (let wave = 1; wave <= maxWaves; wave++) {
      const waveController = new AbortController();
      const timers: ReturnType<typeof setTimeout>[] = [];
      // On the final wave, let the last slot try 'File' type fallback if primary type kept hitting degraded nodes
      const slotPromises: Promise<string>[] = [];

      for (let slot = 0; slot < concurrency; slot++) {
        const slotType = wave === maxWaves && slot === concurrency - 1 && rubType !== 'File' ? 'File' : rubType;
        slotPromises.push(
          new Promise<string>((resolve, reject) => {
            const run = () => {
              if (waveController.signal.aborted) {
                reject(new Error('Aborted'));
                return;
              }
              this.trySingleUploadSlot({
                rubType: slotType,
                rawBytes,
                mimeType,
                safeFileName,
                abortSignal: waveController.signal
              }).then(resolve, reject);
            };

            if (slot === 0) {
              run();
            } else {
              const t = setTimeout(run, slot * staggerMs);
              timers.push(t);
            }
          })
        );
      }

      try {
        const fileId = await Promise.any(slotPromises);
        for (const t of timers) clearTimeout(t);
        waveController.abort();
        if (wave > 1) {
          console.log(`[Rubika] ✅ Upload succeeded on wave ${wave}/${maxWaves} (file_id=${fileId.slice(0, 16)}...)`);
        }
        return fileId;
      } catch (aggErr: any) {
        for (const t of timers) clearTimeout(t);
        waveController.abort();
        const errs: Error[] = aggErr?.errors || [];
        const meaningful = errs.find(e => e?.message && e.message !== 'Aborted');
        if (meaningful) lastError = meaningful.message;
        console.warn(`[Rubika] Upload wave ${wave}/${maxWaves} failed (${lastError})`);
      }
    }

    throw new Error(lastError);
  }

  public async sendMedia(
    mediaType: string,
    fileData: Blob | Uint8Array | ArrayBuffer,
    fileName: string,
    caption?: string,
    targetChannel?: string
  ): Promise<PlatformResult> {
    if (!this.isEnabled()) return { success: false, platform: 'rubika', error: 'ارسال به روبیکا غیرفعال است.' };
    if (!this.isConfigured()) return { success: false, platform: 'rubika', error: 'توکن روبیکا تنظیم نشده است.' };
    if (!targetChannel) return { success: false, platform: 'rubika', error: 'کانال مقصد روبیکا مشخص نشده است.' };

    const typeMap: Record<string, string> = {
      photo: 'Image',
      video: 'Video',
      voice: 'Voice',
      audio: 'Music',
      animation: 'Gif',
      document: 'File'
    };
    const rubType = typeMap[mediaType] || 'File';

    try {
      // 1. Materialize Blob/BunFile to Uint8Array so fetch sends exact Content-Length
      let rawBytes: Uint8Array;
      if (fileData instanceof Blob) {
        rawBytes = new Uint8Array(await fileData.arrayBuffer());
      } else if (fileData instanceof ArrayBuffer) {
        rawBytes = new Uint8Array(fileData);
      } else {
        rawBytes = fileData;
      }

      const ext = (fileName.split('.').pop() || '').toLowerCase();
      const mimeMap: Record<string, string> = {
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        webp: 'image/webp',
        gif: 'image/gif',
        mp4: 'video/mp4',
        mov: 'video/quicktime',
        mkv: 'video/x-matroska',
        mp3: 'audio/mpeg',
        ogg: 'audio/ogg',
        oga: 'audio/ogg',
        wav: 'audio/wav',
        m4a: 'audio/mp4',
        pdf: 'application/pdf'
      };
      const defaultMimeByType: Record<string, string> = {
        photo: 'image/jpeg',
        video: 'video/mp4',
        voice: 'audio/ogg',
        audio: 'audio/mpeg',
        animation: 'video/mp4'
      };
      const mimeType = mimeMap[ext] || defaultMimeByType[mediaType] || 'application/octet-stream';
      const safeFileName = fileName && fileName.trim() ? fileName.trim() : `file.${ext || 'bin'}`;

      // 2. Upload file via staggered multi-slot hedging to bypass degraded Rubika storage DCs
      let fileId: string;
      try {
        fileId = await this.uploadWithHedging({
          rubType,
          rawBytes,
          mimeType,
          safeFileName
        });
      } catch (upErr: any) {
        return {
          success: false,
          platform: 'rubika',
          channel: targetChannel,
          error: upErr?.message || 'آپلود فایل در سرور مدیا روبیکا ناموفق بود: SERVER_ERROR'
        };
      }

      // 3. Send file message (called ONCE with the winning file_id)
      const sendUrl = this.getApiUrl('sendFile');
      let sendRes = await fetch(sendUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: targetChannel,
          file_id: fileId,
          text: caption || ''
        }),
        signal: AbortSignal.timeout(20000)
      });
      let sendData = await sendRes.json() as any;

      // Fallback: If chat_id is not valid, try alternate format (with/without @) and resolved chat GUID
      if (sendData?.dev_message?.includes('chat_id is not valid') || sendData?.status === 'ERROR_GENERIC' || sendData?.status === 'INVALID_INPUT') {
        const altChatId = targetChannel.startsWith('@') ? targetChannel.replace(/^@/, '') : `@${targetChannel}`;
        const guid = await this.resolveChatGuid(targetChannel);
        const fallbacks = [altChatId, ...(guid ? [guid] : [])];
        for (const candidateId of fallbacks) {
          try {
            const altRes = await fetch(sendUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: candidateId,
                file_id: fileId,
                text: caption || ''
              }),
              signal: AbortSignal.timeout(20000)
            });
            const altData = await altRes.json() as any;
            if (altRes.ok && altData?.status === 'OK') {
              sendRes = altRes;
              sendData = altData;
              break;
            }
          } catch {}
        }
      }

      if (sendRes.ok && sendData?.status === 'OK') {
        return {
          success: true,
          platform: 'rubika',
          channel: targetChannel,
          message_id: sendData.data?.message_id
        };
      }
      return {
        success: false,
        platform: 'rubika',
        channel: targetChannel,
        error: `پاسخ روبیکا در ارسال فایل: ${sendData?.dev_message || sendData?.status || sendRes.status}`
      };
    } catch (err: any) {
      return {
        success: false,
        platform: 'rubika',
        channel: targetChannel,
        error: `خطا در آپلود و ارسال فایل به روبیکا: ${err.message}`
      };
    }
  }
}

export const rubikaService = new RubikaService();
