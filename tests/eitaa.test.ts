import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { eitaaService } from '../src/services/eitaa';
import { config } from '../src/config';

describe('EitaaService per-channel token support', () => {
  let fetchSpy: ReturnType<typeof spyOn>;
  let origToken: string;
  let origEnabled: boolean;
  let origApiType: 'eitaayar' | 'direct';

  beforeEach(() => {
    origToken = config.settings.eitaa_token;
    origEnabled = config.settings.enable_eitaa;
    origApiType = config.settings.eitaa_api_type;

    config.settings.enable_eitaa = true;
    config.settings.eitaa_api_type = 'eitaayar';
    config.settings.eitaa_token = 'global_token_123';
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
    config.settings.eitaa_token = origToken;
    config.settings.enable_eitaa = origEnabled;
    config.settings.eitaa_api_type = origApiType;
  });

  it('uses per-channel token override when provided, otherwise falls back to global token', async () => {
    const calledUrls: string[] = [];
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: any) => {
      calledUrls.push(String(input));
      return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }) as typeof fetch);

    await eitaaService.sendText('hello override', '@sikaaphealth', 'channel_token_abc');
    await eitaaService.sendText('hello global', '@other');

    expect(calledUrls[0]).toContain('/api/channel_token_abc/sendMessage');
    expect(calledUrls[1]).toContain('/api/global_token_123/sendMessage');
  });

  it('isConfigured returns true when tokenOverride is given even if global token is empty', () => {
    config.settings.eitaa_token = '';
    expect(eitaaService.isConfigured()).toBe(false);
    expect(eitaaService.isConfigured('channel_token_abc')).toBe(true);
  });
});
