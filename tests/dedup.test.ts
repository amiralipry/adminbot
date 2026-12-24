import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { dispatcher } from '../src/services/dispatcher';
import { baleService } from '../src/services/bale';
import { rubikaService } from '../src/services/rubika';
import { eitaaService } from '../src/services/eitaa';
import { statsService } from '../src/services/stats';
import { botDb } from '../src/services/db';
import { config } from '../src/config';
import type { ChannelProfile } from '../src/types';

describe('Dispatcher duplicate content detection', () => {
  const ch1: ChannelProfile = {
    id: 'dedup_ch_1',
    title: 'کانال اول',
    telegram_id: '@dedup_1',
    bale_id: '@dedup_1_bale',
    rubika_id: '',
    eitaa_id: '',
    is_active: true
  };

  const ch2: ChannelProfile = {
    id: 'dedup_ch_2',
    title: 'کانال دوم',
    telegram_id: '@dedup_2',
    bale_id: '@dedup_2_bale',
    rubika_id: '',
    eitaa_id: '',
    is_active: true
  };

  let baleEnabledSpy: ReturnType<typeof spyOn>;
  let baleSendSpy: ReturnType<typeof spyOn>;
  let rubikaEnabledSpy: ReturnType<typeof spyOn>;
  let eitaaEnabledSpy: ReturnType<typeof spyOn>;
  let statsPlatformSpy: ReturnType<typeof spyOn>;
  let historySpy: ReturnType<typeof spyOn>;
  let origPaused: boolean;
  let origDedupEnabled: boolean | undefined;
  let origAutoRetry: boolean;

  beforeEach(() => {
    origPaused = config.settings.is_paused;
    origDedupEnabled = config.settings.dedup_enabled;
    origAutoRetry = config.settings.auto_retry_enabled;

    config.settings.is_paused = false;
    config.settings.dedup_enabled = true;
    config.settings.auto_retry_enabled = false;

    botDb.clearPublishedContentHashes(ch1.id);
    botDb.clearPublishedContentHashes(ch2.id);

    baleEnabledSpy = spyOn(baleService, 'isEnabled').mockReturnValue(true);
    rubikaEnabledSpy = spyOn(rubikaService, 'isEnabled').mockReturnValue(false);
    eitaaEnabledSpy = spyOn(eitaaService, 'isEnabled').mockReturnValue(false);
    baleSendSpy = spyOn(baleService, 'sendText').mockResolvedValue({
      success: true,
      platform: 'bale',
      message_id: 999
    });
    statsPlatformSpy = spyOn(statsService, 'recordPlatformResults').mockImplementation(() => {});
    historySpy = spyOn(botDb, 'addPostHistory').mockImplementation(() => {});
  });

  afterEach(() => {
    baleEnabledSpy?.mockRestore();
    baleSendSpy?.mockRestore();
    rubikaEnabledSpy?.mockRestore();
    eitaaEnabledSpy?.mockRestore();
    statsPlatformSpy?.mockRestore();
    historySpy?.mockRestore();
    botDb.clearPublishedContentHashes(ch1.id);
    botDb.clearPublishedContentHashes(ch2.id);
    config.settings.is_paused = origPaused;
    config.settings.dedup_enabled = origDedupEnabled;
    config.settings.auto_retry_enabled = origAutoRetry;
  });

  it('blocks duplicate text to the same channel within the dedup window', async () => {
    const first = await dispatcher.broadcastForChannel({
      channel: ch1,
      mediaType: 'text',
      rawText: 'سلام دنیا! این یک خبر جدید است.',
      postId: 'p1'
    });
    expect(first.bale?.success).toBe(true);
    expect(baleSendSpy).toHaveBeenCalledTimes(1);

    // Same content (even with extra whitespace) to same channel should be blocked
    const second = await dispatcher.broadcastForChannel({
      channel: ch1,
      mediaType: 'text',
      rawText: '  سلام   دنیا! این یک خبر جدید است.  ',
      postId: 'p2'
    });
    expect(second.bale?.success).toBe(false);
    expect(second.bale?.skipped).toBe(true);
    expect(second.bale?.duplicate).toBe(true);
    expect(baleSendSpy).toHaveBeenCalledTimes(1);
  });

  it('allows the same content to be sent to a different channel', async () => {
    await dispatcher.broadcastForChannel({
      channel: ch1,
      mediaType: 'text',
      rawText: 'محتوای مشترک بین دو کانال',
      postId: 'p1'
    });

    const resCh2 = await dispatcher.broadcastForChannel({
      channel: ch2,
      mediaType: 'text',
      rawText: 'محتوای مشترک بین دو کانال',
      postId: 'p2'
    });

    expect(resCh2.bale?.success).toBe(true);
    expect(baleSendSpy).toHaveBeenCalledTimes(2);
  });

  it('does not block retry when the previous broadcast failed on all platforms', async () => {
    baleSendSpy.mockResolvedValueOnce({
      success: false,
      platform: 'bale',
      error: 'Temporary error'
    });

    const failedAttempt = await dispatcher.broadcastForChannel({
      channel: ch1,
      mediaType: 'text',
      rawText: 'پیام ناموفق اول',
      postId: 'p_fail'
    });
    expect(failedAttempt.bale?.success).toBe(false);

    baleSendSpy.mockResolvedValueOnce({
      success: true,
      platform: 'bale',
      message_id: 1001
    });

    const retryAttempt = await dispatcher.broadcastForChannel({
      channel: ch1,
      mediaType: 'text',
      rawText: 'پیام ناموفق اول',
      postId: 'p_retry'
    });
    expect(retryAttempt.bale?.success).toBe(true);
    expect(baleSendSpy).toHaveBeenCalledTimes(2);
  });

  it('allows duplicate content when skipDedup is true', async () => {
    await dispatcher.broadcastForChannel({
      channel: ch1,
      mediaType: 'text',
      rawText: 'پیام تست',
      postId: 'p1'
    });

    const res = await dispatcher.broadcastForChannel({
      channel: ch1,
      mediaType: 'text',
      rawText: 'پیام تست',
      postId: 'p2',
      skipDedup: true
    });

    expect(res.bale?.success).toBe(true);
    expect(baleSendSpy).toHaveBeenCalledTimes(2);
  });
});
