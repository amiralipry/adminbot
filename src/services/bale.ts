import { config } from '../config';
import type { PlatformResult } from '../types';

export class BaleService {
  private baseUrl = 'https://tapi.bale.ai/bot';
  private updatesCache: { ts: number; updates: any[] } | null = null;
  private monitorTimer: any = null;
  private isPolling = false;
  private lastUpdateOffset = 0;
  private baleChatIdCache: Map<string, number> = new Map();

  private get token(): string {
    return config.settings.bale_bot_token.trim();
  }

  public isEnabled(): boolean {
    return config.settings.enable_bale;
  }

  public isConfigured(): boolean {
    return Boolean(this.token);
  }

  private getApiUrl(method: string): string {
    return `${this.baseUrl}${this.token}/${method}`;
  }

  public async testConnection(): Promise<PlatformResult> {
    if (!this.token) {
      return { success: false, platform: 'bale', error: 'توکن بازوی بله وارد نشده است.' };
    }

    try {
      const url = this.getApiUrl('getMe');
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      const data = await res.json() as any;

      if (res.ok && data?.ok) {
        const username = data.result?.username || 'Unknown';
        return {
          success: true,
          platform: 'bale',
          message_id: username,
          error: undefined
        };
      }
      return {
        success: false,
        platform: 'bale',
        error: data?.description || `HTTP ${res.status}`
      };
    } catch (err: any) {
      return { success: false, platform: 'bale', error: `خطا در ارتباط با بله: ${err.message}` };
    }
  }

  public async sendText(text: string, targetChannel: string): Promise<PlatformResult> {
    if (!this.isEnabled()) return { success: false, platform: 'bale', error: 'ارسال به بله غیرفعال است.' };
    if (!this.isConfigured()) return { success: false, platform: 'bale', error: 'توکن بله تنظیم نشده است.' };
    if (!targetChannel) return { success: false, platform: 'bale', error: 'کانال مقصد بله مشخص نشده است.' };

    try {
      const url = this.getApiUrl('sendMessage');
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: targetChannel, text }),
        signal: AbortSignal.timeout(20000)
      });
      const data = await res.json() as any;

      if (res.ok && data?.ok) {
        return {
          success: true,
          platform: 'bale',
          channel: targetChannel,
          message_id: data.result?.message_id
        };
      }
      return {
        success: false,
        platform: 'bale',
        channel: targetChannel,
        error: `پاسخ بله: ${data?.description || res.status}`
      };
    } catch (err: any) {
      return {
        success: false,
        platform: 'bale',
        channel: targetChannel,
        error: `خطا در ارسال پیام به بله: ${err.message}`
      };
    }
  }

  public async sendMedia(
    mediaType: string,
    fileData: Blob | Uint8Array | ArrayBuffer,
    fileName: string,
    caption?: string,
    targetChannel?: string
  ): Promise<PlatformResult> {
    if (!this.isEnabled()) return { success: false, platform: 'bale', error: 'ارسال به بله غیرفعال است.' };
    if (!this.isConfigured()) return { success: false, platform: 'bale', error: 'توکن بله تنظیم نشده است.' };
    if (!targetChannel) return { success: false, platform: 'bale', error: 'کانال مقصد بله مشخص نشده است.' };

    const methodMap: Record<string, [string, string]> = {
      photo: ['sendPhoto', 'photo'],
      video: ['sendVideo', 'video'],
      document: ['sendDocument', 'document'],
      voice: ['sendVoice', 'voice'],
      audio: ['sendAudio', 'audio'],
      animation: ['sendAnimation', 'animation']
    };

    const [method, fieldName] = methodMap[mediaType] || ['sendDocument', 'document'];
    const url = this.getApiUrl(method);

    try {
      const formData = new FormData();
      formData.append('chat_id', targetChannel);

      const blob = fileData instanceof Blob ? fileData : new Blob([fileData]);
      formData.append(fieldName, blob, fileName);

      if (caption) {
        formData.append('caption', caption);
      }

      const res = await fetch(url, {
        method: 'POST',
        body: formData,
        signal: AbortSignal.timeout(60000)
      });
      const data = await res.json() as any;

      if (res.ok && data?.ok) {
        return {
          success: true,
          platform: 'bale',
          channel: targetChannel,
          message_id: data.result?.message_id
        };
      }
      return {
        success: false,
        platform: 'bale',
        channel: targetChannel,
        error: `پاسخ بله: ${data?.description || res.status}`
      };
    } catch (err: any) {
      return {
        success: false,
        platform: 'bale',
        channel: targetChannel,
        error: `خطا در ارسال مدیا به بله: ${err.message}`
      };
    }
  }

  public async getChat(targetChannel: string): Promise<{ ok: boolean; result?: any }> {
    if (!this.token || !targetChannel) return { ok: false };
    try {
      const url = `${this.getApiUrl('getChat')}?chat_id=${encodeURIComponent(targetChannel)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const data = await res.json() as any;
      if (res.ok && data?.ok && data?.result) {
        return { ok: true, result: data.result };
      }
      return { ok: false };
    } catch {
      return { ok: false };
    }
  }

  /**
   * Extracts a real channel post from a Bale update, ignoring join/leave/service events (message_id === 0).
   */
  public extractRealChannelPost(u: any): any | null {
    const post = u?.channel_post || u?.message;
    if (!post || !post.chat) return null;
    if (post.chat.type && post.chat.type !== 'channel') return null;
    if (!post.message_id || Number(post.message_id) <= 0) return null;
    if (
      post.left_chat_member ||
      post.new_chat_members ||
      post.new_chat_member ||
      post.new_chat_title ||
      post.new_chat_photo ||
      post.delete_chat_photo ||
      post.pinned_message
    ) {
      return null;
    }
    return post;
  }

  public async getRecentUpdates(): Promise<any[]> {
    if (!this.token) return [];
    const now = Date.now();
    if (this.updatesCache && now - this.updatesCache.ts < 15_000) {
      return this.updatesCache.updates;
    }
    try {
      const url = `${this.getApiUrl('getUpdates')}?offset=-100&limit=100`;
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      const data = await res.json() as any;
      if (res.ok && data?.ok && Array.isArray(data.result)) {
        const realUpdates = data.result.filter((u: any) => this.extractRealChannelPost(u) !== null);
        this.updatesCache = { ts: now, updates: realUpdates };
        return realUpdates;
      }
    } catch {
      // Ignore network errors and fall back to empty list
    }
    return this.updatesCache?.updates || [];
  }

  public startChannelMonitor(): void {
    if (this.monitorTimer) return;
    if (!this.isEnabled() || !this.isConfigured()) return;
    console.log('[Bale] Channel post monitor started (Interval: 10s)');
    this.pollChannelUpdates().catch(() => {});
    this.monitorTimer = setInterval(() => {
      this.pollChannelUpdates().catch(() => {});
    }, 10_000);
  }

  public stopChannelMonitor(): void {
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
  }

  public async pollChannelUpdates(): Promise<void> {
    if (this.isPolling || !this.isEnabled() || !this.isConfigured()) return;
    this.isPolling = true;
    try {
      const { statsService } = await import('./stats');
      // Drain up to 5 batches per cycle so join/leave noise never hides real channel posts
      for (let batch = 0; batch < 5; batch++) {
        const offsetParam = this.lastUpdateOffset > 0 ? `?offset=${this.lastUpdateOffset}&limit=100` : '?limit=100';
        const res = await fetch(`${this.getApiUrl('getUpdates')}${offsetParam}`, {
          signal: AbortSignal.timeout(10000)
        });
        const data = await res.json() as any;
        if (!res.ok || !data?.ok || !Array.isArray(data.result) || data.result.length === 0) {
          break;
        }

        let maxId = this.lastUpdateOffset - 1;
        for (const u of data.result) {
          if (typeof u.update_id === 'number' && u.update_id > maxId) {
            maxId = u.update_id;
          }
          const post = this.extractRealChannelPost(u);
          if (!post) continue;

          const postChatId = Number(post.chat.id);
          const postUsername = (post.chat.username || '').toLowerCase();
          const matched = config.settings.channels.find(ch => {
            if (!ch.is_active || !ch.bale_id) return false;
            const handle = ch.bale_id.replace(/^@/, '').trim().toLowerCase();
            if (handle && postUsername && handle === postUsername) return true;
            if (String(ch.bale_id).trim() === String(postChatId)) return true;
            const cachedId = this.baleChatIdCache.get(ch.id);
            return cachedId !== undefined && cachedId === postChatId;
          });

          if (matched && post.date) {
            this.baleChatIdCache.set(matched.id, postChatId);
            const { dateKey } = statsService.getTehranInfo(new Date(post.date * 1000));
            statsService.recordBaleLivePost(matched.id, dateKey, Number(post.message_id));
          } else {
            console.log(`[Bale] Observed unmatched post in ${post.chat.title || post.chat.username || postChatId} (msg_id=${post.message_id})`);
          }
        }

        if (maxId >= this.lastUpdateOffset) {
          this.lastUpdateOffset = maxId + 1;
        } else {
          break;
        }

        if (data.result.length < 100) break;
      }
    } catch {
      // Ignore transient network errors
    } finally {
      this.isPolling = false;
    }
  }
}

export const baleService = new BaleService();
