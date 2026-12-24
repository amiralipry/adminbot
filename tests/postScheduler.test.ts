import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { postScheduler } from '../src/services/postScheduler';
import { dispatcher } from '../src/services/dispatcher';
import { statsService } from '../src/services/stats';
import { config } from '../src/config';
import type { ChannelProfile } from '../src/types';

describe('PostScheduler status & stats accuracy', () => {
  const createdIds: string[] = [];
  let origChannels: ChannelProfile[];
  let origPaused: boolean;
  let broadcastSpy: ReturnType<typeof spyOn>;
  let statsSpy: ReturnType<typeof spyOn>;

  const testChannel: ChannelProfile = {
    id: 'test_sch_ch',
    title: 'کانال تست زمان‌بندی',
    telegram_id: '@test_sch',
    bale_id: '@test_sch_bale',
    rubika_id: '@test_sch_rub',
    eitaa_id: '',
    is_active: true
  };

  beforeEach(() => {
    origChannels = config.settings.channels;
    origPaused = config.settings.is_paused;
    config.settings.channels = [testChannel];
    config.settings.is_paused = false;

    statsSpy = spyOn(statsService, 'recordChannelPost').mockImplementation(() => {});
  });

  afterEach(() => {
    broadcastSpy?.mockRestore();
    statsSpy?.mockRestore();
    config.settings.channels = origChannels;
    config.settings.is_paused = origPaused;
    for (const id of createdIds) {
      postScheduler.deleteScheduledPost(id);
    }
    createdIds.length = 0;
  });

  it('marks post as failed and does NOT record stats when all platforms fail', async () => {
    broadcastSpy = spyOn(dispatcher, 'broadcastForChannel').mockResolvedValue({
      bale: { success: false, platform: 'bale', error: 'Bale timeout' },
      rubika: { success: false, platform: 'rubika', error: 'Rubika 500' }
    });

    const post = postScheduler.addScheduledPost({
      targetChannelId: testChannel.id,
      mediaType: 'text',
      rawText: 'تست شکست کامل',
      source: 'test',
      scheduledTime: Date.now() - 1000
    });
    createdIds.push(post.id);

    await postScheduler.checkAndExecuteDuePosts();

    const updated = postScheduler.getPostById(post.id)!;
    expect(updated.status).toBe('failed');
    expect(updated.error).toContain('Bale timeout');
    expect(updated.error).toContain('Rubika 500');
    expect(updated.executedAt).toBeDefined();
    expect(statsSpy).not.toHaveBeenCalled();
  });

  it('marks post as failed and does NOT record stats when all platforms are skipped', async () => {
    broadcastSpy = spyOn(dispatcher, 'broadcastForChannel').mockResolvedValue({
      bale: { success: false, skipped: true, error: 'غیرفعال' },
      rubika: { success: false, skipped: true, error: 'غیرفعال' }
    });

    const post = postScheduler.addScheduledPost({
      targetChannelId: testChannel.id,
      mediaType: 'text',
      rawText: 'تست رد شدن همه',
      source: 'test',
      scheduledTime: Date.now() - 1000
    });
    createdIds.push(post.id);

    await postScheduler.checkAndExecuteDuePosts();

    const updated = postScheduler.getPostById(post.id)!;
    expect(updated.status).toBe('failed');
    expect(statsSpy).not.toHaveBeenCalled();
  });

  it('marks post as partial and records stats when at least one platform succeeds and another fails', async () => {
    const callOrder: string[] = [];
    broadcastSpy = spyOn(dispatcher, 'broadcastForChannel').mockImplementation(async () => {
      callOrder.push('broadcast');
      return {
        bale: { success: true, platform: 'bale', message_id: 101 },
        rubika: { success: false, platform: 'rubika', error: 'Rubika network error' }
      };
    });
    statsSpy.mockImplementation(() => {
      callOrder.push('stats');
    });

    const post = postScheduler.addScheduledPost({
      targetChannelId: testChannel.id,
      mediaType: 'text',
      rawText: 'تست موفقیت جزئی',
      source: 'test',
      scheduledTime: Date.now() - 1000
    });
    createdIds.push(post.id);

    await postScheduler.checkAndExecuteDuePosts();

    const updated = postScheduler.getPostById(post.id)!;
    expect(updated.status).toBe('partial');
    expect(updated.error).toContain('Rubika network error');
    expect(callOrder).toEqual(['broadcast', 'stats']);
  });

  it('marks post as completed and records stats AFTER broadcast when all platforms succeed', async () => {
    const callOrder: string[] = [];
    broadcastSpy = spyOn(dispatcher, 'broadcastForChannel').mockImplementation(async () => {
      callOrder.push('broadcast');
      return {
        bale: { success: true, platform: 'bale', message_id: 201 },
        rubika: { success: true, platform: 'rubika', message_id: 202 },
        eitaa: { success: false, skipped: true, error: 'غیرفعال' }
      };
    });
    statsSpy.mockImplementation(() => {
      callOrder.push('stats');
    });

    const post = postScheduler.addScheduledPost({
      targetChannelId: testChannel.id,
      mediaType: 'text',
      rawText: 'تست موفقیت کامل',
      source: 'test',
      scheduledTime: Date.now() - 1000
    });
    createdIds.push(post.id);

    await postScheduler.checkAndExecuteDuePosts();

    const updated = postScheduler.getPostById(post.id)!;
    expect(updated.status).toBe('completed');
    expect(updated.error).toBeUndefined();
    expect(callOrder).toEqual(['broadcast', 'stats']);
  });
});
