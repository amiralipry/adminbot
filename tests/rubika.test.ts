import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { rubikaService } from '../src/services/rubika';
import { config } from '../src/config';

describe('RubikaService sendMedia upload', () => {
  let fetchSpy: ReturnType<typeof spyOn>;
  let origToken: string;
  let origEnabled: boolean;

  beforeEach(() => {
    origToken = config.settings.rubika_bot_token;
    origEnabled = config.settings.enable_rubika;
    config.settings.enable_rubika = true;
    config.settings.rubika_bot_token = 'test_rubika_token';
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
    config.settings.rubika_bot_token = origToken;
    config.settings.enable_rubika = origEnabled;
  });

  it('materializes Blob/bytes with explicit MIME type and completes 3-step upload', async () => {
    let uploadedFormFile: File | null = null;
    let sendFileCount = 0;

    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/requestSendFile')) {
        return new Response(JSON.stringify({
          status: 'OK',
          data: { upload_url: 'https://upload.rubika.ir/test_upload' }
        }), { status: 200 });
      }
      if (url === 'https://upload.rubika.ir/test_upload') {
        const body = init?.body as FormData;
        uploadedFormFile = body.get('file') as File;
        return new Response(JSON.stringify({
          status: 'OK',
          data: { file_id: 'rub_file_123' }
        }), { status: 200 });
      }
      if (url.endsWith('/sendFile')) {
        sendFileCount++;
        return new Response(JSON.stringify({
          status: 'OK',
          data: { message_id: 'rub_msg_456' }
        }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch);

    const inputBlob = new Blob([new Uint8Array([1, 2, 3, 4])]);
    const res = await rubikaService.sendMedia('photo', inputBlob, 'photo.jpg', 'کپشن تست', '@sikaaphealth');

    expect(res.success).toBe(true);
    expect(res.message_id).toBe('rub_msg_456');
    expect(sendFileCount).toBe(1);
    expect(uploadedFormFile).not.toBeNull();
    expect(uploadedFormFile!.type).toBe('image/jpeg');
    expect(uploadedFormFile!.size).toBe(4);
  });

  it('bypasses degraded Rubika upload slots returning SERVER_ERROR via hedged slots and calls sendFile only once', async () => {
    let slotCounter = 0;
    let sendFileCount = 0;

    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: any) => {
      const url = String(input);
      if (url.endsWith('/requestSendFile')) {
        slotCounter++;
        return new Response(JSON.stringify({
          status: 'OK',
          data: { upload_url: `https://upload.rubika.ir/slot_${slotCounter}` }
        }), { status: 200 });
      }
      if (url.startsWith('https://upload.rubika.ir/slot_')) {
        // First 3 slots simulate degraded Rubika storage DCs returning SERVER_ERROR; 4th slot succeeds
        if (!url.endsWith('slot_4')) {
          return new Response(JSON.stringify({ status: 'SERVER_ERROR' }), { status: 200 });
        }
        return new Response(JSON.stringify({
          status: 'OK',
          data: { file_id: 'healthy_dc_file_999' }
        }), { status: 200 });
      }
      if (url.endsWith('/sendFile')) {
        sendFileCount++;
        return new Response(JSON.stringify({
          status: 'OK',
          data: { message_id: 'rub_msg_recovered' }
        }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch);

    const res = await rubikaService.sendMedia('photo', new Uint8Array([9, 8, 7]), 'test.jpg', 'کپشن', '@sikaaphealth');
    expect(res.success).toBe(true);
    expect(res.message_id).toBe('rub_msg_recovered');
    expect(slotCounter).toBeGreaterThanOrEqual(4);
    expect(sendFileCount).toBe(1);
  });
});
