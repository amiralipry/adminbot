import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { handleWebRequest } from '../src/web/server';
import { postScheduler } from '../src/services/postScheduler';
import { config } from '../src/config';

describe('Dashboard Scheduled Posts API', () => {
  const createdIds: string[] = [];
  let origAuthEnabled: boolean | undefined;

  beforeEach(() => {
    origAuthEnabled = config.settings.dashboard_auth_enabled;
    config.settings.dashboard_auth_enabled = false;
  });

  afterEach(() => {
    config.settings.dashboard_auth_enabled = origAuthEnabled;
    for (const id of createdIds) {
      postScheduler.deleteScheduledPost(id);
    }
    createdIds.length = 0;
  });

  it('creates, lists, updates, cancels, and deletes a scheduled post via HTTP API', async () => {
    const futureTime = Date.now() + 3600_000;

    // 1. Create
    const createRes = await handleWebRequest(
      new Request('http://localhost/api/scheduled-posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target_channel_id: 'all',
          text: 'پست زمان‌بندی شده از API داشبورد',
          scheduled_time: futureTime
        })
      })
    );
    expect(createRes.status).toBe(201);
    const createdJson = (await createRes.json()) as any;
    expect(createdJson.success).toBe(true);
    expect(createdJson.post.status).toBe('pending');
    const postId = createdJson.post.id as string;
    createdIds.push(postId);

    // 2. List
    const listRes = await handleWebRequest(new Request('http://localhost/api/scheduled-posts?status=pending'));
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as any;
    expect(listJson.success).toBe(true);
    expect(listJson.posts.some((p: any) => p.id === postId)).toBe(true);

    // 3. Update (PATCH)
    const newTime = Date.now() + 7200_000;
    const patchRes = await handleWebRequest(
      new Request(`http://localhost/api/scheduled-posts/${postId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'متن ویرایش‌شده',
          scheduled_time: newTime
        })
      })
    );
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as any;
    expect(patchJson.success).toBe(true);
    expect(patchJson.post.rawText).toBe('متن ویرایش‌شده');
    expect(patchJson.post.scheduledTime).toBe(newTime);

    // 4. Cancel
    const cancelRes = await handleWebRequest(
      new Request(`http://localhost/api/scheduled-posts/${postId}/cancel`, { method: 'POST' })
    );
    expect(cancelRes.status).toBe(200);
    const cancelJson = (await cancelRes.json()) as any;
    expect(cancelJson.success).toBe(true);
    expect(cancelJson.post.status).toBe('cancelled');

    // 5. Delete
    const delRes = await handleWebRequest(
      new Request(`http://localhost/api/scheduled-posts/${postId}`, { method: 'DELETE' })
    );
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as any;
    expect(delJson.success).toBe(true);
    expect(postScheduler.getPostById(postId)).toBeUndefined();
  });

  it('rejects invalid scheduled time or unknown channel', async () => {
    const badTimeRes = await handleWebRequest(
      new Request('http://localhost/api/scheduled-posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target_channel_id: 'all',
          text: 'تست زمان گذشته',
          scheduled_time: Date.now() - 60_000
        })
      })
    );
    expect(badTimeRes.status).toBe(400);

    const badChRes = await handleWebRequest(
      new Request('http://localhost/api/scheduled-posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target_channel_id: 'non_existent_channel',
          text: 'تست کانال نامعتبر',
          scheduled_time: Date.now() + 60_000
        })
      })
    );
    expect(badChRes.status).toBe(400);
  });
});
