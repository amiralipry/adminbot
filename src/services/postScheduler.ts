import { join } from 'path';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import type { ScheduledPost, PlatformResult } from '../types';
import { dispatcher } from './dispatcher';
import { statsService } from './stats';
import { config } from '../config';
import { botDb } from './db';

const BASE_DIR = process.cwd();
const DATA_DIR = join(BASE_DIR, 'data');
const SCHEDULE_FILE = join(DATA_DIR, 'scheduled_posts.json');

export class PostScheduleManager {
  private static instance: PostScheduleManager;
  private posts: ScheduledPost[] = [];
  private intervalTimer: any = null;
  private isProcessing = false;

  private constructor() {
    this.ensureDataDir();
    this.load();
  }

  public static getInstance(): PostScheduleManager {
    if (!PostScheduleManager.instance) {
      PostScheduleManager.instance = new PostScheduleManager();
    }
    return PostScheduleManager.instance;
  }

  private ensureDataDir(): void {
    if (!existsSync(DATA_DIR)) {
      try {
        mkdirSync(DATA_DIR, { recursive: true });
      } catch (err) {
        console.error('[PostScheduler] Error creating data dir:', err);
      }
    }
  }
  private load(): void {
    try {
      this.posts = botDb.getScheduledPosts();
    } catch (err) {
      console.error('[PostScheduler] Error reading scheduled posts from SQLite:', err);
      this.posts = [];
    }
  }

  private save(): void {
    try {
      for (const p of this.posts) {
        botDb.saveScheduledPost(p);
      }
    } catch (err) {
      console.error('[PostScheduler] Error saving scheduled posts to SQLite:', err);
    }
  }

  public start(): void {
    if (this.intervalTimer) return;
    console.log('[PostScheduler] Post scheduling background service started (check interval: 15s)');

    this.intervalTimer = setInterval(() => {
      this.checkAndExecuteDuePosts().catch((err) => {
        console.error('[PostScheduler] Error in checkAndExecuteDuePosts:', err);
      });
    }, 15000);

    // Initial check
    this.checkAndExecuteDuePosts().catch(() => {});
  }

  public stop(): void {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
      console.log('[PostScheduler] Post scheduling stopped.');
    }
  }

  public addScheduledPost(params: {
    targetChannelId: string;
    mediaType: string;
    fileId?: string;
    fileData?: string; // base64
    fileName?: string;
    caption?: string;
    rawText?: string;
    source: string;
    scheduledTime: number; // Unix timestamp in ms
    creatorUsername?: string;
  }): ScheduledPost {
    const d = new Date(params.scheduledTime);
    const { jalaliDate, timeStr } = statsService.getTehranInfo(d);
    const scheduledTimeStr = `${jalaliDate} ساعت ${timeStr}`;

    const newPost: ScheduledPost = {
      id: `sch_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      targetChannelId: params.targetChannelId,
      mediaType: params.mediaType,
      fileId: params.fileId,
      fileData: params.fileData,
      fileName: params.fileName,
      caption: params.caption,
      rawText: params.rawText,
      source: params.source,
      scheduledTime: params.scheduledTime,
      scheduledTimeStr,
      status: 'pending',
      createdAt: Date.now(),
      creatorUsername: params.creatorUsername
    };

    this.posts.push(newPost);
    this.save();
    console.log(`[PostScheduler] ⏰ Post scheduled for ${newPost.targetChannelId} at ${scheduledTimeStr} (ID: ${newPost.id})`);
    return newPost;
  }

  public getPendingPosts(): ScheduledPost[] {
    return this.posts.filter(p => p.status === 'pending');
  }

  public getAllPosts(): ScheduledPost[] {
    return [...this.posts];
  }

  public getPostById(id: string): ScheduledPost | undefined {
    return this.posts.find(p => p.id === id);
  }

  public updateScheduledPost(
    id: string,
    updates: {
      targetChannelId?: string;
      scheduledTime?: number;
      caption?: string;
      rawText?: string;
    }
  ): ScheduledPost | null {
    const found = this.posts.find(p => p.id === id);
    if (!found || found.status !== 'pending') {
      return null;
    }

    if (updates.targetChannelId !== undefined) {
      found.targetChannelId = updates.targetChannelId;
    }
    if (updates.scheduledTime !== undefined) {
      found.scheduledTime = updates.scheduledTime;
      const { jalaliDate, timeStr } = statsService.getTehranInfo(new Date(updates.scheduledTime));
      found.scheduledTimeStr = `${jalaliDate} ساعت ${timeStr}`;
    }
    if (updates.caption !== undefined) {
      found.caption = updates.caption;
    }
    if (updates.rawText !== undefined) {
      found.rawText = updates.rawText;
    }

    this.save();
    return found;
  }

  public deleteScheduledPost(id: string): boolean {
    const idx = this.posts.findIndex(p => p.id === id);
    if (idx === -1) return false;
    this.posts.splice(idx, 1);
    try {
      botDb.deleteScheduledPost(id);
    } catch (err) {
      console.error('[PostScheduler] Error deleting scheduled post from SQLite:', err);
    }
    return true;
  }

  public cancelScheduledPost(id: string): boolean {
    const found = this.posts.find(p => p.id === id);
    if (found && found.status === 'pending') {
      found.status = 'cancelled';
      this.save();
      console.log(`[PostScheduler] Post ${id} cancelled.`);
      return true;
    }
    return false;
  }

  public async executeScheduledPost(item: ScheduledPost): Promise<ScheduledPost> {
    console.log(`[PostScheduler] 🚀 Executing scheduled post ${item.id} for channel ${item.targetChannelId}...`);

    const targetChannels = item.targetChannelId === 'all'
      ? config.settings.channels.filter(c => c.is_active)
      : config.settings.channels.filter(c => c.id === item.targetChannelId);

    if (targetChannels.length === 0) {
      item.status = 'failed';
      item.error = 'کانال مقصد یافت نشد یا غیرفعال است';
      item.executedAt = Date.now();
      this.save();
      return item;
    }

    try {
      let filePath: string | undefined;
      let fileDataBuffer: ArrayBuffer | undefined;
      let fileName = item.fileName || 'file';

      if (item.fileData) {
        const buf = Buffer.from(item.fileData, 'base64');
        fileDataBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
      } else if (item.fileId) {
        const { telegramBot } = await import('../bot/telegram');
        const dl = await (telegramBot as any).downloadTelegramFileStream(item.fileId);
        filePath = dl.filePath;
        fileName = dl.fileName || fileName;
      }

      let totalSuccessCount = 0;
      let totalFailedCount = 0;
      const failedDetails: string[] = [];
      const skippedDetails: string[] = [];
      const channelResults: Record<string, Record<string, PlatformResult>> = {};

      for (let i = 0; i < targetChannels.length; i++) {
        const ch = targetChannels[i];
        if (!ch) continue;

        const res = await dispatcher.broadcastForChannel({
          channel: ch,
          mediaType: item.mediaType,
          fileData: fileDataBuffer,
          filePath,
          fileName,
          caption: item.caption,
          rawText: item.rawText,
          source: item.source || `@${item.creatorUsername || 'Scheduler'}`,
          postId: `sch_${item.id}`,
          keepTempFile: i < targetChannels.length - 1
        });

        channelResults[ch.id] = res;

        let channelHadSuccess = false;
        for (const [plat, platRes] of Object.entries(res)) {
          if (platRes.success) {
            totalSuccessCount++;
            channelHadSuccess = true;
          } else if (!platRes.skipped) {
            totalFailedCount++;
            failedDetails.push(`${ch.title} (${plat}): ${platRes.error || 'خطای نامشخص'}`);
          } else {
            skippedDetails.push(`${ch.title} (${plat}): ${platRes.error || 'رد شد'}`);
          }
        }

        // Record channel post stats ONLY after confirming at least one platform actually succeeded
        if (channelHadSuccess) {
          statsService.recordChannelPost({
            channel: ch,
            mediaType: item.mediaType,
            postId: `sch_${item.id}`
          });
        }
      }

      item.results = channelResults;
      item.executedAt = Date.now();

      if (totalSuccessCount === 0) {
        item.status = 'failed';
        item.error = failedDetails.length > 0
          ? failedDetails.join(' | ')
          : (skippedDetails.join(' | ') || 'هیچ پلتفرمی با موفقیت ارسال نشد');
        console.warn(`[PostScheduler] ❌ Scheduled post ${item.id} failed: ${item.error}`);
      } else if (totalFailedCount > 0) {
        item.status = 'partial';
        item.error = failedDetails.join(' | ');
        console.warn(`[PostScheduler] ⚠️ Scheduled post ${item.id} partially succeeded (${totalSuccessCount} ok, ${totalFailedCount} failed).`);
      } else {
        item.status = 'completed';
        item.error = undefined;
        console.log(`[PostScheduler] ✅ Scheduled post ${item.id} successfully broadcasted!`);
      }

      this.save();
    } catch (execErr: any) {
      console.error(`[PostScheduler] ❌ Failed to broadcast scheduled post ${item.id}:`, execErr);
      item.status = 'failed';
      item.error = execErr?.message || String(execErr);
      item.executedAt = Date.now();
      this.save();
    }

    return item;
  }

  public async checkAndExecuteDuePosts(): Promise<void> {
    if (this.isProcessing) return;
    this.isProcessing = true;

    try {
      const now = Date.now();
      const duePosts = this.posts.filter(p => p.status === 'pending' && p.scheduledTime <= now);

      for (const item of duePosts) {
        await this.executeScheduledPost(item);
      }
    } finally {
      this.isProcessing = false;
    }
  }
}

export const postScheduler = PostScheduleManager.getInstance();
