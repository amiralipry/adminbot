import { Bot, InlineKeyboard, InputFile, Keyboard, type Context } from 'grammy';
import { join } from 'path';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'fs';
import { config } from '../config';
import { dispatcher } from '../services/dispatcher';
import { statsService } from '../services/stats';
import { dailyReportScheduler } from '../services/scheduler';
import { geminiService } from '../services/gemini';
import { postScheduler } from '../services/postScheduler';
import { retryQueue } from '../services/retryQueue';
import { baleService } from '../services/bale';
import { botDb } from '../services/db';
import type { ChannelProfile, DeliveredPromptMessage, PendingApprovalPost, PlatformResult } from '../types';

function escapeHtml(text?: string): string {
  if (!text) return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const SUB_BRAND_CHANNELS = [
  { key: 'arbiana', title: 'کرم ضدچروک آربیانا', telegramId: '@Arbiyanacream', baleId: '@arbiana' },
  { key: 'caviar', title: 'خاویار آربیانا', telegramId: '@caviararbiyana', baleId: '@caviararbiyana' },
  { key: 'sunscreen', title: 'ضدآفتاب سورملینا', telegramId: '@surmelynasunscreen', baleId: '@surmelynasunscreen' },
  { key: 'foot', title: 'افشانه پا سورملینا', telegramId: '@surmelynafootdeodorant', baleId: '@surmelynafootdeodorant' },
  { key: 'deodorant', title: 'مام اسپری سورملینا', telegramId: '@surmelynadeodorant', baleId: '@surmelyna' },
  { key: 'bodycolon', title: 'بادی کلن سورملینا', telegramId: '@surmelynabodycolon', baleId: '@surmelynabodycolon' }
] as const;

interface SubBrandPending {
  id: string;
  mediaType: string;
  fileId?: string;
  text?: string;
  caption?: string;
  isAlbum?: boolean;
  albumItems?: { mediaType: string; fileId: string }[];
  selected: Set<string>;
  resolved: boolean;
  deliveredMessages?: DeliveredPromptMessage[];
  createdAt: number;
}

export class TelegramBotManager {
  private static instance: TelegramBotManager;
  public bot: Bot | null = null;
  public isRunning = false;
  private botStartTime = 0;
  private maintenanceTimer: any = null;

  private albumBuffer: Map<string, { messages: any[]; timer: any }> = new Map();
  private pendingUploads: Map<string, { mediaType: string; fileId: string; fileName: string; caption?: string; date: number }> = new Map();
  private pendingSchedule: Map<string, { targetId: string; uploadKey: string; timestamp: number }> = new Map();
  public pendingApprovals: Map<string, PendingApprovalPost> = new Map();
  private pendingSubBrands: Map<string, SubBrandPending> = new Map();
  private adminEditSessions: Map<number, { approvalId: string; platform: 'all' | 'bale' | 'rubika' | 'eitaa' }> = new Map();
  private pendingChannelWizard: Map<number, {
    step: 'title' | 'telegram_id' | 'bale_id' | 'rubika_id' | 'edit_eitaa_token' | 'edit_eitaa_id';
    channelId?: string;
    data: Partial<ChannelProfile>;
    timestamp: number;
  }> = new Map();

  private constructor() {}

  public static getInstance(): TelegramBotManager {
    if (!TelegramBotManager.instance) {
      TelegramBotManager.instance = new TelegramBotManager();
    }
    return TelegramBotManager.instance;
  }

  private scheduleAutoDeleteMessage(chatId: string | number, messageId: number, delayMs: number = 300000): void {
    setTimeout(async () => {
      try {
        if (this.bot) {
          await this.bot.api.deleteMessage(chatId, messageId);
          console.log(`[Telegram] Auto-deleted approval message ${messageId} in chat ${chatId} after ${delayMs / 1000}s`);
        }
      } catch (err: any) {
        console.warn(`[Telegram] Could not auto-delete message ${messageId} in chat ${chatId}:`, err?.message || err);
      }
    }, delayMs);
  }

  private isAuthorizedAdmin(input?: any): boolean {
    if (!input) return false;
    let username: string | undefined;
    let userId: number | undefined;

    if (typeof input === 'string') {
      const trimmed = input.trim();
      if (/^-?\d+$/.test(trimmed)) {
        userId = Number(trimmed);
      } else {
        username = trimmed;
      }
    } else if (typeof input === 'number') {
      userId = input;
    } else if (typeof input === 'object') {
      username = input.username;
      userId = input.id;
    }

    if (userId && config.settings.admin_chat_ids) {
      const numUserId = Number(userId);
      if (config.settings.admin_chat_ids.some(id => Number(id) === numUserId)) {
        return true;
      }
    }

    if (username) {
      const clean = username.toLowerCase().replace(/^@/, '').trim();
      const allowed = config.settings.allowed_admin_usernames.map(u => u.toLowerCase().replace(/^@/, '').trim());
      if (allowed.includes(clean)) return true;
    }

    return false;
  }

  private get restrictedUsername(): string {
    return (process.env.RESTRICTED_ADMIN_USERNAME || config.settings.restricted_admin_username || '').toLowerCase().replace(/^@/, '');
  }

  public isRestrictedAdmin(username?: string): boolean {
    if (!username) return false;
    const clean = username.toLowerCase().replace(/^@/, '');
    const restricted = this.restrictedUsername;
    return Boolean(restricted && clean === restricted);
  }

  public isChannelAllowedForUser(username: string | undefined, channelId: string): boolean {
    if (!username) return false;
    if (this.isRestrictedAdmin(username)) {
      return channelId === 'yakashef';
    }
    return this.isAuthorizedAdmin(username);
  }

  public isFullAdmin(username?: string): boolean {
    if (!username) return false;
    if (this.isRestrictedAdmin(username)) return false;
    return this.isAuthorizedAdmin(username);
  }

  private getBottomReplyKeyboard(isRestricted = false): Keyboard {
    if (isRestricted) {
      return new Keyboard()
        .text('⏰ پست‌های زمان‌بندی‌شده من')
        .text('🌙 راهنمای یاکاشف')
        .resized()
        .persistent();
    }
    return new Keyboard()
      .text('🏠 منوی اصلی').text('📢 کانال‌ها').text('📊 گزارش امروز').row()
      .text('⏰ زمان‌بندی‌ها').text('💬 بات گفتینو').text('⚙️ تنظیمات').row()
      .text('📡 تست اتصال').text('🤖 هوش مصنوعی').text('📜 لاگ‌ها')
      .resized()
      .persistent();
  }

  private getMainMenuKeyboard(): InlineKeyboard {
    return new InlineKeyboard()
      .text('📢 کانال‌ها و زمان‌بندی', 'cb:channels_menu')
      .text('⚙️ تنظیمات و ابزارها', 'cb:settings_menu')
      .row()
      .text('📊 گزارش روزانه', 'cb:daily_report')
      .text('💬 بات گفتینو', 'cb:goftino_status');
  }

  private getChannelsMenuKeyboard(): InlineKeyboard {
    const kb = new InlineKeyboard();
    for (let i = 0; i < config.settings.channels.length; i++) {
      const ch = config.settings.channels[i];
      if (!ch) continue;
      const statusDot = ch.is_active ? '🟢' : '🔴';
      kb.text(`${statusDot} ${ch.title}`, `cb:ch:${ch.id}`);
      if (i % 2 === 1) kb.row();
    }
    if (config.settings.channels.length % 2 !== 0) kb.row();

    kb.text('➕ افزودن کانال', 'cb:add_channel_wizard')
      .text('⏰ صف زمان‌بندی', 'cb:list_scheduled')
      .row()
      .text('🔙 بازگشت', 'cb:main_menu');
    return kb;
  }

  private renderChannelsMenuHtml(): string {
    const activeCount = config.settings.channels.filter(c => c.is_active).length;
    return (
      `📢 <b>کانال‌ها و زمان‌بندی (${activeCount}/${config.settings.channels.length} فعال)</b>\n\n` +
      `برای مدیریت، تست ارسال یا فعال/غیرفعال‌سازی روی هر کانال کلیک کنید:`
    );
  }

  private getSettingsMenuKeyboard(): InlineKeyboard {
    const pauseText = config.settings.is_paused ? '▶️ ادامه سیستم (Resume)' : '⏸️ توقف سیستم (Pause)';
    const approvalText = config.settings.approval_mode_enabled ? '📋 تایید دستی: 🟢' : '📋 تایید دستی: 🔴';
    const adFilterText = config.settings.ad_filter_enabled ? '🛡️ فیلتر تبلیغ: 🟢' : '🛡️ فیلتر تبلیغ: 🔴';

    return new InlineKeyboard()
      .text(pauseText, 'cb:toggle_global')
      .row()
      .text(approvalText, 'cb:toggle_approval')
      .text(adFilterText, 'cb:toggle_adfilter')
      .row()
      .text('🤖 هوش مصنوعی', 'cb:ai_menu')
      .text('📡 تست اتصال', 'cb:test_conns')
      .row()
      .text('📜 آخرین لاگ‌ها', 'cb:logs')
      .text('🔄 تازه‌سازی', 'cb:main_menu')
      .row()
      .text('🔙 بازگشت', 'cb:main_menu');
  }

  private renderSettingsMenuHtml(): string {
    const sys = config.settings.is_paused ? '🔴 متوقف (Paused)' : '🟢 فعال';
    const appr = config.settings.approval_mode_enabled ? '🟢 فعال' : '🔴 غیرفعال';
    const ad = config.settings.ad_filter_enabled ? '🟢 فعال' : '🔴 غیرفعال';
    return (
      `⚙️ <b>تنظیمات سیستم بازنشر</b>\n\n` +
      `▫️ وضعیت کلی: <b>${sys}</b>\n` +
      `▫️ تایید دستی قبل از ارسال: <b>${appr}</b>\n` +
      `▫️ فیلتر هوشمند تبلیغات: <b>${ad}</b>\n\n` +
      `👇 از دکمه‌های زیر برای تغییر وضعیت استفاده کنید:`
    );
  }

  private getAiSettingsKeyboard(): InlineKeyboard {
    const current = config.settings.ai_provider || 'auto';
    const autoIcon = current === 'auto' ? '🔘 ' : '';
    const geminiIcon = current === 'gemini' ? '🔘 ' : '';
    const geminiBackupIcon = current === 'gemini_backup' ? '🔘 ' : '';
    const gapgptIcon = current === 'gapgpt' ? '🔘 ' : '';
    const gemmaIcon = current === 'gapgpt_gemma' ? '🔘 ' : '';
    const lunaIcon = current === 'gpt_6_luna' ? '🔘 ' : '';

    return new InlineKeyboard()
      .text(`${autoIcon}🔄 خودکار هوشمند (پیش‌فرض)`, 'cb:set_ai:auto')
      .row()
      .text(`${geminiIcon}💎 گوگل جمینای اصلی`, 'cb:set_ai:gemini')
      .text(`${geminiBackupIcon}🛡️ جمینای پشتیبان`, 'cb:set_ai:gemini_backup')
      .row()
      .text(`${gapgptIcon}⚡ گپ جی‌پی‌تی (GPT-4o)`, 'cb:set_ai:gapgpt')
      .text(`${gemmaIcon}🧠 گپ جما (Gemma 26B)`, 'cb:set_ai:gapgpt_gemma')
      .row()
      .text(`${lunaIcon}🔮 اوپن‌ای‌آی لونا (GPT-6 Luna)`, 'cb:set_ai:gpt_6_luna')
      .row()
      .text('🔙 بازگشت به منوی اصلی', 'cb:main_menu');
  }

  private renderAiSettingsHtml(): string {
    const active = geminiService.getProviderDisplayName();
    return (
      `🤖 <b>تنظیمات موتور هوش مصنوعی ربات</b>\n\n` +
      `📌 <b>ارائه‌دهنده فعال فعلی:</b> <b>${active}</b>\n\n` +
      `🔹 <b>گزینه‌های موجود:</b>\n` +
      `▫️ <b>خودکار هوشمند:</b> استفاده از جمینای اصلی و سوییچ خودکار به جمینای پشتیبان و گپ جی‌پی‌تی در صورت بروز محدودیت\n` +
      `▫️ <b>گوگل جمینای اصلی:</b> فعالیت فقط با کلید اول گوگل\n` +
      `▫️ <b>جمینای پشتیبان:</b> فعالیت فقط با کلید دوم گوگل\n` +
      `▫️ <b>گپ جی‌پی‌تی (GPT-4o):</b> فعالیت با API گپ جی‌پی‌تی مدل ChatGPT 4o\n` +
      `▫️ <b>گپ جما (Gemma 26B A4B):</b> فعالیت با مدل قدرتمند gapgpt-gemma-26b-a4b\n` +
      `▫️ <b>اوپن‌ای‌آی لونا (GPT-6 Luna):</b> فعالیت با مدل پیشرفته gpt-6-luna\n\n` +
      `👇 لطفاً موتور مورد نظر خود را انتخاب کنید:`
    );
  }

  private getDailyReportKeyboard(): InlineKeyboard {
    const toggleText = config.settings.daily_report_enabled ? '🔴 غیرفعال‌سازی ارسال خودکار' : '🟢 فعال‌سازی ارسال خودکار';
    return new InlineKeyboard()
      .text('🚀 ارسال فوری گزارش به گروه', 'cb:send_report_now')
      .row()
      .text('👁️ پیش‌نمایش گزارش روزانه', 'cb:preview_report')
      .text(toggleText, 'cb:toggle_daily_report')
      .row()
      .text('🔙 بازگشت به منوی اصلی', 'cb:main_menu');
  }

  private renderDailyReportHtml(): string {
    const status = config.settings.daily_report_enabled ? '🟢 فعال (هر روز رأس ساعت ۱۹:۰۰)' : '🔴 غیرفعال';
    const groupTitle = config.settings.report_group_title || 'سیکاپ سوشال';
    const groupId = config.settings.report_group_id ? `<code>${config.settings.report_group_id}</code>` : '⚠️ <i>تنظیم‌نشده (لطفاً دستور /setreport را در گروه بفرستید)</i>';
    const lastDate = config.settings.last_daily_report_date || 'هنوز ارسال نشده';

    return (
      `📊 <b>تنظیمات و مدیریت گزارش روزانه ۱۹:۰۰</b>\n\n` +
      `⚙️ <b>وضعیت گزارش‌دهی:</b> ${status}\n` +
      `⏰ <b>ساعت ارسال:</b> <code>${config.settings.daily_report_time || '19:00'}</code> (به وقت تهران)\n` +
      `👥 <b>گروه مقصد:</b> <b>${groupTitle}</b> (${groupId})\n` +
      `📅 <b>آخرین گزارش ارسالی:</b> <code>${lastDate}</code>\n\n` +
      `💡 <b>دستورات ارسال دستی گزارش در هر لحظه:</b>\n` +
      `▫️ <code>/sendreport</code> یا ارسال متن <b>«ارسال گزارش»</b>: ارسال مستقیم گزارش به گروه\n` +
      `▫️ <code>/report</code> یا ارسال متن <b>«گزارش بده»</b>: مشاهده آنی گزارش همین‌جا\n` +
      `▫️ <code>/setreport</code>: ثبت گروه فعلی به عنوان مقصد گزارش`
    );
  }

  private getChannelKeyboard(ch: ChannelProfile): InlineKeyboard {
    const statusText = ch.is_active ? '🔴 غیرفعال‌سازی این کانال' : '🟢 فعال‌سازی این کانال';
    return new InlineKeyboard()
      .text(statusText, `cb:toggle_ch:${ch.id}`)
      .text('🚀 ارسال پست تست', `cb:test_post:${ch.id}`)
      .row()
      .text('🟠 تنظیم ایتا (توکن / آیدی)', `cb:set_eitaa:${ch.id}`)
      .row()
      .text('🗑️ حذف این کانال', `cb:del_ch_ask:${ch.id}`)
      .text('🔙 بازگشت به منوی اصلی', 'cb:main_menu');
  }

  private renderMainMenuHtml(userName: string): string {
    const status = config.settings.is_paused
      ? '🔴 <b>متوقف شده (Paused)</b>'
      : '🟢 <b>در حال کار و بازنشر فعال</b>';

    const approvalStatus = config.settings.approval_mode_enabled
      ? '🟢 <b>فعال (پست‌ها پیش از ارسال به پیام‌رسان‌ها منتظر تایید ادمین می‌مانند)</b>'
      : '🔴 <b>غیرفعال (ارسال آنی و خودکار)</b>';

    const adStatus = config.settings.ad_filter_enabled
      ? '🟢 <b>فعال (حذف خودکار تبلیغات و لینک‌های غیرمرتبط)</b>'
      : '🔴 <b>غیرفعال</b>';

    let channelsList = '';
    for (const ch of config.settings.channels) {
      const icon = ch.is_active ? '🟢' : '🔴';
      channelsList += `▫️ ${icon} <b>${ch.title}</b> (<code>${ch.telegram_id}</code>)\n`;
    }

    const aiProviderName = geminiService.getProviderDisplayName();

    return (
      `سلام <b>${userName}</b> عزیز 🌺\n` +
      `به پنل مدیریت ربات بازنشر چندکاناله (تلگرام ➔ بله و روبیکا) خوش آمدید.\n\n` +
      `⚙️ <b>وضعیت کلی سیستم:</b> ${status}\n` +
      `🤖 <b>هوش مصنوعی فعال:</b> <b>${aiProviderName}</b>\n` +
      `📋 <b>حالت تایید دستی:</b> ${approvalStatus}\n` +
      `🛡️ <b>فیلتر تبلیغات ناخواسته:</b> ${adStatus}\n` +
      `🔄 <b>سیستم صف و تلاش مجدد:</b> 🟢 فعال (تا ۳ بار تلاش هوشمند)\n\n` +
      `📢 <b>کانال‌های تحت مدیریت:</b>\n` +
      `${channelsList}\n` +
      `👇 از دکمه‌های شیشه‌ای زیر برای کنترل و بررسی استفاده کنید:`
    );
  }

  public async sendFailureAlert(info: {
    channel: ChannelProfile;
    platform: string;
    error: string;
    mediaType: string;
    source: string;
    attempts: number;
    retryJobId?: number;
  }): Promise<void> {
    if (!this.bot) return;

    const platformFa = info.platform === 'bale' ? '🍃 بله' : (info.platform === 'rubika' ? '🟣 روبیکا' : (info.platform === 'eitaa' ? '🟠 ایتا' : '📥 دانلود تلگرام'));
    const mediaFa = info.mediaType === 'video' ? 'ویدیو' : (info.mediaType === 'photo' ? 'تصویر' : (info.mediaType === 'text' ? 'متن' : 'فایل'));

    let timeStr = 'لحظاتی پیش';
    try {
      timeStr = new Intl.DateTimeFormat('fa-IR', {
        timeZone: 'Asia/Tehran',
        hour: '2-digit',
        minute: '2-digit'
      }).format(new Date());
    } catch {}

    const alertText = (
      `⚠️ <b>عدم ارسال به ${platformFa}</b>\n` +
      `📢 <b>${info.channel.title}</b> (${mediaFa} • ${timeStr})\n` +
      `💬 <code>${info.error.slice(0, 180)}</code>`
    );

    const targetChatIds = new Set<string | number>();
    if (config.settings.admin_chat_ids) {
      for (const id of config.settings.admin_chat_ids) targetChatIds.add(id);
    }
    if (config.settings.report_group_id) {
      targetChatIds.add(config.settings.report_group_id);
    }

    const kb = info.retryJobId
      ? new InlineKeyboard().text('🔄 تلاش مجدد', `cb:retry_job:${info.retryJobId}`)
      : undefined;

    // Failure alerts are sent to admins and to the report group
    for (const chatId of targetChatIds) {
      try {
        const sentMsg = await this.bot.api.sendMessage(chatId, alertText, {
          parse_mode: 'HTML',
          ...(kb ? { reply_markup: kb } : {})
        });
        if (String(chatId) === String(config.settings.report_group_id)) {
          this.scheduleAutoDeleteMessage(chatId, sentMsg.message_id, 10 * 60 * 1000);
        }
      } catch (err) {
        console.error(`[Telegram] Failed to send failure alert to ${chatId}:`, err);
      }
    }
  }

  public async sendBroadcastNotification(
    channel: ChannelProfile,
    mediaType: string,
    results: Record<string, PlatformResult>,
    previewText?: string
  ): Promise<void> {
    if (!this.bot || !config.settings.admin_chat_ids || config.settings.admin_chat_ids.length === 0) return;

    const bRes = results.bale;
    const rRes = results.rubika;
    const eRes = results.eitaa;

    const bIcon = bRes ? (bRes.success ? '✅ ارسال شد' : (bRes.skipped ? '⚪ غیرفعال' : `❌ خطا (${bRes.error || 'نامشخص'})`)) : '⚪';
    const rIcon = rRes ? (rRes.success ? '✅ ارسال شد' : (rRes.skipped ? '⚪ غیرفعال' : `❌ خطا (${rRes.error || 'نامشخص'})`)) : '⚪';
    const eIcon = eRes ? (eRes.success ? '✅ ارسال شد' : (eRes.skipped ? '⚪ غیرفعال' : `❌ خطا (${eRes.error || 'نامشخص'})`)) : '⚪';

    const mediaFa = mediaType === 'video' ? 'ویدیو' : (mediaType === 'photo' ? 'تصویر' : (mediaType === 'text' ? 'متن' : (mediaType === 'album' ? 'آلبوم' : 'فایل')));
    const snippet = previewText ? `\n\n📝 <b>متن:</b> <i>${escapeHtml(previewText.slice(0, 150))}</i>` : '';

    const text = (
      `🚀 <b>گزارش بازنشر محتوا در پیام‌رسان‌ها</b>\n\n` +
      `📢 <b>کانال:</b> <b>${channel.title}</b> (<code>${channel.telegram_id}</code>)\n` +
      `📦 <b>نوع محتوا:</b> ${mediaFa}\n\n` +
      `📊 <b>وضعیت انتشار:</b>\n` +
      `▫️ 🍃 <b>بله:</b> ${bIcon}\n` +
      `▫️ 🟣 <b>روبیکا:</b> ${rIcon}\n` +
      `▫️ 🟠 <b>ایتا:</b> ${eIcon}` +
      snippet
    );

    const targetChatIds = new Set<string | number>();
    if (config.settings.admin_chat_ids) {
      for (const id of config.settings.admin_chat_ids) targetChatIds.add(id);
    }
    if (config.settings.report_group_id) {
      targetChatIds.add(config.settings.report_group_id);
    }

    // Broadcast notifications are sent to admins and to the report group
    for (const chatId of targetChatIds) {
      try {
        const sentMsg = await this.bot.api.sendMessage(chatId, text, { parse_mode: 'HTML' });
        if (String(chatId) === String(config.settings.report_group_id)) {
          this.scheduleAutoDeleteMessage(chatId, sentMsg.message_id, 10 * 60 * 1000);
        }
      } catch (err) {
        try {
          const sentMsg = await this.bot.api.sendMessage(chatId, text.replace(/<[^>]*>/g, ''));
          if (String(chatId) === String(config.settings.report_group_id)) {
            this.scheduleAutoDeleteMessage(chatId, sentMsg.message_id, 10 * 60 * 1000);
          }
        } catch (innerErr) {
          console.warn(`[Telegram] Failed to send broadcast notification to ${chatId}:`, err);
        }
      }
    }
  }

  public transformLinksForPlatforms(text: string, channel: ChannelProfile): { bale: string; rubika: string; eitaa: string } {
    const tgClean = channel.telegram_id.replace(/^@/, '');
    const baleClean = channel.bale_id ? channel.bale_id.replace(/^@/, '') : tgClean;
    const rubikaClean = channel.rubika_id ? channel.rubika_id.replace(/^@/, '') : tgClean;
    const eitaaClean = channel.eitaa_id ? channel.eitaa_id.replace(/^@/, '') : tgClean;

    const tgRegex = new RegExp(`(?:https?://)?(?:t\\.me/|@)${tgClean}\\b`, 'gi');
    const tgLinkRegex = new RegExp(`https?://t\\.me/${tgClean}\\b`, 'gi');

    let baleText = text
      .replace(tgLinkRegex, `https://ble.ir/${baleClean}`)
      .replace(tgRegex, `@${baleClean}`);

    let rubikaText = text
      .replace(tgLinkRegex, `https://rubika.ir/${rubikaClean}`)
      .replace(tgRegex, `@${rubikaClean}`);

    let eitaaText = text
      .replace(tgLinkRegex, `https://eitaa.com/${eitaaClean}`)
      .replace(tgRegex, `@${eitaaClean}`);

    return { bale: baleText, rubika: rubikaText, eitaa: eitaaText };
  }

  public getApprovalKeyboard(approvalId: string): InlineKeyboard {
    return new InlineKeyboard()
      .text('✅ تایید و ارسال سراسری', `cb:appr_ok:${approvalId}`)
      .text('❌ لغو ارسال', `cb:appr_no:${approvalId}`)
      .row()
      .text('✏️ ویرایش متن', `cb:appr_edit:${approvalId}`)
      .text('✨ بهینه‌سازی با هوش مصنوعی', `cb:appr_ai:${approvalId}`)
      .row()
      .text('🔗 تبدیل هوشمند لینک‌ها', `cb:appr_links:${approvalId}`)
      .text('👁️ پیش‌نمایش پلتفرم‌ها', `cb:appr_preview:${approvalId}`)
      .row()
      .text('🍃 فقط بله', `cb:appr_send:bale:${approvalId}`)
      .text('🟣 فقط روبیکا', `cb:appr_send:rubika:${approvalId}`)
      .text('🟠 فقط ایتا', `cb:appr_send:eitaa:${approvalId}`);
  }

  private async requestApprovalForPost(msg: any, channel: ChannelProfile, mediaType: string, fileId?: string): Promise<void> {
    if (!this.bot) return;

    const approvalId = `appr_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const source = msg.chat?.username ? `@${msg.chat.username}` : channel.title;
    const postId = String(msg.message_id);

    let filePath: string | undefined;
    let fileName: string | undefined;
    let downloadErrorMsg: string | undefined;

    // Stream download immediately to data/temp to avoid holding in RAM
    if (fileId) {
      try {
        const dl = await this.downloadTelegramFileStream(fileId);
        filePath = dl.filePath;
        fileName = dl.fileName;
      } catch (dlErr: any) {
        console.error('[Telegram] Error downloading stream for approval:', dlErr);
        const errText = dlErr?.message || String(dlErr);
        if (errText.includes('file is too big')) {
          downloadErrorMsg = '⚠️ <b>هشدار حجم فایل:</b> این فایل بالای ۲۰ مگابایت است و Bot API رسمی تلگرام اجازه دانلود آن را نمی‌دهد (برای ارسال، از پنل وب استفاده کنید).';
        } else {
          downloadErrorMsg = `⚠️ <b>خطا در دانلود فایل از تلگرام:</b> ${escapeHtml(errText.slice(0, 120))}`;
        }
      }
    }

    const approvalPost: PendingApprovalPost = {
      id: approvalId,
      channelId: channel.id,
      channelTitle: channel.title,
      channel,
      mediaType,
      fileId,
      filePath,
      fileName,
      text: msg.text,
      caption: msg.caption,
      source,
      postId,
      createdAt: Date.now(),
      date: Date.now()
    };

    botDb.savePendingApproval(approvalPost);
    this.pendingApprovals.set(approvalId, approvalPost);

    const mediaFa = mediaType === 'video' ? 'ویدیو' : (mediaType === 'photo' ? 'تصویر' : (mediaType === 'text' ? 'متن' : 'فایل'));
    const contentPreview = escapeHtml((msg.text || msg.caption || '(بدون کپشن/متن)').slice(0, 300));

    const kb = this.getApprovalKeyboard(approvalId);

    const promptText = (
      `📋 <b>پست جدید در انتظار تایید ادمین برای بازنشر!</b>\n\n` +
      `📢 <b>کانال مبدأ:</b> <b>${channel.title}</b> (<code>${channel.telegram_id}</code>)\n` +
      `📦 <b>نوع محتوا:</b> ${mediaFa}\n\n` +
      `📝 <b>پیش‌نمایش محتوا:</b>\n` +
      `<i>${contentPreview}</i>\n\n` +
      (downloadErrorMsg ? `${downloadErrorMsg}\n\n` : '') +
      `👇 لطفاً بررسی کرده و از دکمه‌های زیر برای تایید، ویرایش یا بهینه‌سازی استفاده کنید:`
    );

    const targetChatIds = new Set<string | number>();
    if (config.settings.admin_chat_ids) {
      for (const id of config.settings.admin_chat_ids) targetChatIds.add(id);
    }
    if (config.settings.report_group_id) {
      targetChatIds.add(config.settings.report_group_id);
    }

    let deliveredCount = 0;
    const deliveredMessages: DeliveredPromptMessage[] = [];
    const isMediaPrompt = Boolean(fileId && mediaType && mediaType !== 'text');
    for (const chatId of targetChatIds) {
      try {
        const sentMsg = await this.sendMediaOrTextPrompt(chatId, promptText, kb, mediaType, fileId);
        deliveredCount++;
        const sentIsMedia = Boolean(sentMsg?.photo || sentMsg?.video || sentMsg?.animation || sentMsg?.document || sentMsg?.audio || sentMsg?.voice || isMediaPrompt);
        if (sentMsg?.message_id) {
          deliveredMessages.push({ chatId, messageId: sentMsg.message_id, isMedia: sentIsMedia });
        }
        // If sent to the report group (or any group), auto-delete after 5 minutes (300,000 ms)
        if (String(chatId) === String(config.settings.report_group_id)) {
          this.scheduleAutoDeleteMessage(chatId, sentMsg.message_id, 5 * 60 * 1000);
        }
      } catch (err) {
        console.error(`[Telegram] Failed to send approval request to ${chatId}:`, err);
      }
    }

    if (deliveredCount === 0 && config.settings.report_group_id) {
      try {
        const sentMsg = await this.sendMediaOrTextPrompt(config.settings.report_group_id, promptText, kb, mediaType, fileId);
        deliveredCount++;
        const sentIsMedia = Boolean(sentMsg?.photo || sentMsg?.video || sentMsg?.animation || sentMsg?.document || sentMsg?.audio || sentMsg?.voice || isMediaPrompt);
        if (sentMsg?.message_id) {
          deliveredMessages.push({ chatId: config.settings.report_group_id, messageId: sentMsg.message_id, isMedia: sentIsMedia });
        }
        this.scheduleAutoDeleteMessage(config.settings.report_group_id, sentMsg.message_id, 5 * 60 * 1000);
        console.log(`[Telegram] Delivered approval card to report group (${config.settings.report_group_id}) as fallback.`);
      } catch (grpErr) {
        console.error('[Telegram] Failed to send fallback approval to report group:', grpErr);
      }
    }

    if (deliveredMessages.length > 0) {
      approvalPost.deliveredMessages = deliveredMessages;
      this.pendingApprovals.set(approvalId, approvalPost);
      botDb.savePendingApproval(approvalPost);
    }

    if (deliveredCount === 0) {
      console.warn('[Telegram] Approval card could not be delivered to any admin chat. Broadcasting directly to avoid dropping post.');
      const results = await dispatcher.broadcastForChannel({
        channel,
        mediaType,
        filePath,
        fileName,
        caption: msg.caption || '',
        rawText: msg.text,
        source,
        postId
      });
      await this.sendBroadcastNotification(channel, mediaType, results, msg.caption || msg.text);
    }
  }

  private async requestApprovalForAlbum(params: {
    channel: ChannelProfile;
    items: { mediaType: string; fileId: string; filePath: string; fileName: string }[];
    caption?: string;
    source: string;
    postId: string;
  }): Promise<void> {
    if (!this.bot) return;
    const { channel, items, caption = '', source, postId } = params;
    const approvalId = `appr_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;

    const approvalPost: PendingApprovalPost = {
      id: approvalId,
      channelId: channel.id,
      channelTitle: channel.title,
      channel,
      mediaType: 'album',
      caption,
      isAlbum: true,
      albumItems: items.map((it, idx) => ({
        messageId: idx + 1,
        mediaType: it.mediaType,
        fileId: it.fileId,
        filePath: it.filePath,
        fileName: it.fileName,
        caption: idx === 0 ? caption : undefined
      })),
      source,
      postId,
      createdAt: Date.now(),
      date: Date.now()
    };

    botDb.savePendingApproval(approvalPost);
    this.pendingApprovals.set(approvalId, approvalPost);

    const kb = this.getApprovalKeyboard(approvalId);
    const contentPreview = escapeHtml((caption || '(بدون کپشن)').slice(0, 300));

    const promptText = (
      `📸 <b>آلبوم جدید (${items.length} رسانه) در انتظار تایید ادمین!</b>\n\n` +
      `📢 <b>کانال مبدأ:</b> <b>${channel.title}</b> (<code>${channel.telegram_id}</code>)\n` +
      `📦 <b>تعداد اقلام:</b> ${items.length} آیتم چندرسانه‌ای\n\n` +
      `📝 <b>کپشن آلبوم:</b>\n` +
      `<i>${contentPreview}</i>\n\n` +
      `👇 جهت انتشار منسجم در بله، روبیکا و ایتا انتخاب نمایید:`
    );

    const targetChatIds = new Set<string | number>();
    if (config.settings.admin_chat_ids) {
      for (const id of config.settings.admin_chat_ids) targetChatIds.add(id);
    }
    if (config.settings.report_group_id) {
      targetChatIds.add(config.settings.report_group_id);
    }

    let deliveredCount = 0;
    const deliveredMessages: DeliveredPromptMessage[] = [];
    for (const chatId of targetChatIds) {
      try {
        const sentMsg = await this.bot.api.sendMessage(chatId, promptText, {
          parse_mode: 'HTML',
          reply_markup: kb
        });
        deliveredCount++;
        if (sentMsg?.message_id) {
          deliveredMessages.push({ chatId, messageId: sentMsg.message_id, isMedia: false });
        }
        // If sent to the report group (or any group), auto-delete after 5 minutes (300,000 ms)
        if (String(chatId) === String(config.settings.report_group_id)) {
          this.scheduleAutoDeleteMessage(chatId, sentMsg.message_id, 5 * 60 * 1000);
        }
      } catch (err) {
        try {
          const sentMsg = await this.bot.api.sendMessage(chatId, promptText.replace(/<[^>]*>/g, ''), {
            reply_markup: kb
          });
          deliveredCount++;
          if (sentMsg?.message_id) {
            deliveredMessages.push({ chatId, messageId: sentMsg.message_id, isMedia: false });
          }
          if (String(chatId) === String(config.settings.report_group_id)) {
            this.scheduleAutoDeleteMessage(chatId, sentMsg.message_id, 5 * 60 * 1000);
          }
        } catch (innerErr) {
          console.error(`[Telegram] Failed to send album approval to ${chatId}:`, err);
        }
      }
    }

    if (deliveredCount === 0 && config.settings.report_group_id) {
      try {
        const sentMsg = await this.bot.api.sendMessage(config.settings.report_group_id, promptText, {
          parse_mode: 'HTML',
          reply_markup: kb
        });
        deliveredCount++;
        if (sentMsg?.message_id) {
          deliveredMessages.push({ chatId: config.settings.report_group_id, messageId: sentMsg.message_id, isMedia: false });
        }
        this.scheduleAutoDeleteMessage(config.settings.report_group_id, sentMsg.message_id, 5 * 60 * 1000);
        console.log(`[Telegram] Delivered album approval card to report group (${config.settings.report_group_id}) as fallback.`);
      } catch (grpErr) {
        console.error('[Telegram] Failed to send fallback album approval to report group:', grpErr);
      }
    }

    if (deliveredCount === 0) {
      console.warn('[Telegram] Album approval card could not be delivered to any admin chat. Broadcasting directly.');
      const results = await dispatcher.broadcastAlbumForChannel({
        channel,
        items,
        caption,
        source,
        postId
      });
      await this.sendBroadcastNotification(channel, 'album', results, caption);
    }
  }

  public async downloadTelegramFileStream(fileId: string): Promise<{ filePath: string; fileName: string; fileSize: number }> {
    if (!this.bot) throw new Error('Bot not initialized');
    let lastErr: any;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const file = await this.bot.api.getFile(fileId);
        if (!file.file_path) throw new Error('File path not found');

        const token = config.settings.telegram_bot_token.trim();
        const downloadUrl = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
        const rawFileName = file.file_path.split('/').pop() || `file_${Date.now()}`;
        const tempDir = join(process.cwd(), 'data', 'temp');
        if (!existsSync(tempDir)) {
          mkdirSync(tempDir, { recursive: true });
        }
        const cleanFileName = rawFileName.replace(/[^a-zA-Z0-9._-]/g, '_');
        const targetPath = join(tempDir, `dl_${Date.now()}_${cleanFileName}`);

        const res = await fetch(downloadUrl, { signal: AbortSignal.timeout(30000) });
        if (!res.ok) {
          throw new Error(`خطا در دانلود فایل تلگرام: ${res.status}`);
        }

        const arrayBuf = await res.arrayBuffer();
        await Bun.write(targetPath, arrayBuf);
        return { filePath: targetPath, fileName: rawFileName, fileSize: arrayBuf.byteLength };
      } catch (err: any) {
        lastErr = err;
        const msg = err?.message || String(err);
        if (msg.includes('file is too big') || attempt === 3) {
          throw err;
        }
        console.warn(`[Telegram] downloadTelegramFileStream attempt ${attempt}/3 failed (${msg}), retrying in 2s...`);
        await new Promise(r => setTimeout(r, 2000));
      }
    }
    throw lastErr;
  }

  private async downloadTelegramFile(fileId: string): Promise<{ data: ArrayBuffer; fileName: string }> {
    if (!this.bot) throw new Error('Bot not initialized');
    const file = await this.bot.api.getFile(fileId);
    if (!file.file_path) throw new Error('File path not found');

    const token = config.settings.telegram_bot_token.trim();
    const downloadUrl = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
    const res = await fetch(downloadUrl);
    const data = await res.arrayBuffer();
    const fileName = file.file_path.split('/').pop() || 'file';

    return { data, fileName };
  }

  private async processAlbum(messages: any[], channel: ChannelProfile): Promise<void> {
    if (messages.length === 0) return;
    const firstMsg = messages[0];
    const postId = `album_${firstMsg.message_id}`;
    const source = firstMsg.chat?.username ? `@${firstMsg.chat.username}` : channel.title;

    statsService.recordChannelPost({ channel, mediaType: 'album', postId });

    let commonCaption = '';
    for (const m of messages) {
      if (m.caption) {
        commonCaption = m.caption;
        break;
      }
    }

    const items: { mediaType: string; fileId: string; filePath: string; fileName: string }[] = [];

    for (const m of messages) {
      let mediaType = 'photo';
      let fileId = '';
      if (m.photo) {
        mediaType = 'photo';
        fileId = m.photo[m.photo.length - 1].file_id;
      } else if (m.video) {
        mediaType = 'video';
        fileId = m.video.file_id;
      } else if (m.document) {
        mediaType = 'document';
        fileId = m.document.file_id;
      }

      if (fileId) {
        try {
          const dl = await this.downloadTelegramFileStream(fileId);
          items.push({
            mediaType,
            fileId,
            filePath: dl.filePath,
            fileName: dl.fileName
          });
        } catch (err) {
          console.error('[Telegram] Error downloading album item:', err);
        }
      }
    }

    if (items.length === 0) return;

    // Trigger PV sub-brand forward prompt for Sikaap Health posts
    if (channel.id === 'health') {
      const albumFileItems = items.map(it => ({ mediaType: it.mediaType, fileId: it.fileId }));
      this.promptSubBrandForward({
        mediaType: 'album',
        caption: commonCaption,
        isAlbum: true,
        albumItems: albumFileItems
      }).catch(err => console.error('[SubBrand] Error sending album PV prompt:', err));
    }

    if (config.settings.approval_mode_enabled) {
      await this.requestApprovalForAlbum({
        channel,
        items,
        caption: commonCaption,
        source,
        postId
      });
      return;
    }

    const results = await dispatcher.broadcastAlbumForChannel({
      channel,
      items,
      caption: commonCaption,
      source,
      postId
    });
    await this.sendBroadcastNotification(channel, 'album', results, commonCaption);
  }

  private async processChannelMessage(msg: any, channel: ChannelProfile): Promise<void> {
    const postId = String(msg.message_id);
    const source = msg.chat?.username ? `@${msg.chat.username}` : channel.title;

    let mediaType = 'text';
    let fileId: string | undefined;

    if (msg.photo) {
      mediaType = 'photo';
      fileId = msg.photo[msg.photo.length - 1].file_id;
    } else if (msg.video) {
      mediaType = 'video';
      fileId = msg.video.file_id;
    } else if (msg.document) {
      mediaType = 'document';
      fileId = msg.document.file_id;
    } else if (msg.voice) {
      mediaType = 'voice';
      fileId = msg.voice.file_id;
    } else if (msg.audio) {
      mediaType = 'audio';
      fileId = msg.audio.file_id;
    } else if (msg.animation) {
      mediaType = 'animation';
      fileId = msg.animation.file_id;
    }

    // Immediately record that this channel published a post today on Telegram
    statsService.recordChannelPost({
      channel,
      mediaType,
      postId
    });

    // Trigger PV sub-brand forward prompt for Sikaap Health posts
    if (channel.id === 'health') {
      this.promptSubBrandForward({
        mediaType,
        fileId,
        text: msg.text,
        caption: msg.caption
      }).catch(err => console.error('[SubBrand] Error sending PV prompt:', err));
    }

    // Check if Approval Mode is enabled
    if (config.settings.approval_mode_enabled) {
      console.log(`[Telegram] Approval mode is ON. Queueing post from "${channel.title}" for admin approval.`);
      await this.requestApprovalForPost(msg, channel, mediaType, fileId);
      return;
    }

    // 1. Plain text
    if (!fileId && msg.text) {
      const results = await dispatcher.broadcastForChannel({
        channel,
        mediaType: 'text',
        rawText: msg.text,
        source,
        postId
      });
      await this.sendBroadcastNotification(channel, 'text', results, msg.text);
      return;
    }

    // 2. Media with streaming from disk
    if (fileId) {
      try {
        const { filePath, fileName } = await this.downloadTelegramFileStream(fileId);
        const results = await dispatcher.broadcastForChannel({
          channel,
          mediaType,
          filePath,
          fileName,
          caption: msg.caption || '',
          source,
          postId
        });
        await this.sendBroadcastNotification(channel, mediaType, results, msg.caption);
      } catch (err: any) {
        console.error('[Telegram] Error downloading or dispatching media:', err);
        statsService.recordPlatformResults({
          channel,
          mediaType,
          results: {
            bale: { success: false, error: 'خطا در دریافت مدیا' },
            rubika: { success: false, error: 'خطا در دریافت مدیا' }
          }
        });
        await this.sendFailureAlert({
          channel,
          platform: 'telegram_download',
          error: `خطا در دریافت فایل از تلگرام: ${err?.message || err}`,
          mediaType,
          source,
          attempts: 1
        }).catch(() => {});
      }
    }
  }

  public async start(): Promise<void> {
    const token = config.settings.telegram_bot_token.trim();
    if (!token) {
      console.warn('[Telegram] Bot token is missing.');
      return;
    }

    this.bot = new Bot(token, {
      client: {
        timeoutSeconds: 20,
      },
    });

    // Connect failure alert listener to dispatcher
    dispatcher.onPlatformFailure = (info) => {
      this.sendFailureAlert(info).catch((err) => {
        console.error('[Telegram] Error sending failure alert:', err);
      });
    };

    // Auto-record admin chat IDs whenever an authorized admin interacts
    this.bot.use(async (ctx, next) => {
      if (ctx.message?.text) {
        console.log(`[Telegram Inbound] From: @${ctx.from?.username || 'none'} (${ctx.from?.id}) | Chat: ${ctx.chat?.id} | Text: "${ctx.message.text}"`);
      }
      if (ctx.from && this.isAuthorizedAdmin(ctx.from)) {
        config.addAdminChatId(ctx.from.id);
      }
      return next();
    });

    // Pre-resolve and cache Telegram numerical chat IDs for all channels
    for (const ch of config.settings.channels) {
      if (ch.telegram_id && !ch.telegram_chat_id) {
        try {
          const chat = await this.bot.api.getChat(ch.telegram_id);
          if (chat?.id) {
            config.setChannelTelegramChatId(ch.id, chat.id);
            console.log(`[Telegram] Resolved and cached chat ID for "${ch.title}": ${chat.id}`);
          }
        } catch (err: any) {
          console.warn(`[Telegram] Could not resolve chat ID for "${ch.title}" (${ch.telegram_id}):`, err.message || err);
        }
      }
    }

    // ================= Channel Post Listener =================
    // Only listen to new channel_post events (not edited_channel_post) so editing old posts never re-triggers approval/broadcast.
    this.bot.on('channel_post', async (ctx) => {
      const post = ctx.channelPost;
      if (!post) return;

      // Safety guard: ignore posts created significantly before the bot started
      if (this.botStartTime > 0 && post.date && post.date * 1000 < this.botStartTime - 60_000) {
        console.log(`[Telegram] Skipping old channel_post (postId=${post.message_id}, postDate=${post.date})`);
        return;
      }

      const chatIdStr = String(post.chat.id);
      const chatHandle = post.chat.username ? `@${post.chat.username}` : '';
      
      let matched = config.getChannelByTelegram(chatIdStr);
      if (!matched && chatHandle) {
        matched = config.getChannelByTelegram(chatHandle);
      }

      if (!matched) {
        console.log(`[Telegram] Post from unmonitored channel: ${chatHandle || chatIdStr} (id: ${chatIdStr})`);
        return;
      }

      console.log(`[Telegram] Received post for channel "${matched.title}" (${matched.telegram_id})`);

      // Album grouping
      if (post.media_group_id) {
        const mgId = post.media_group_id;
        const existing = this.albumBuffer.get(mgId);

        if (!existing) {
          const timer = setTimeout(() => {
            const entry = this.albumBuffer.get(mgId);
            this.albumBuffer.delete(mgId);
            if (entry) {
              this.processAlbum(entry.messages, matched).catch((err) => {
                console.error('[Telegram] Error in processAlbum:', err);
              });
            }
          }, 1500);

          this.albumBuffer.set(mgId, { messages: [post], timer });
        } else {
          existing.messages.push(post);
        }
        return;
      }

      // Single message (processed in background so it never blocks Telegram update polling)
      this.processChannelMessage(post, matched).catch((err) => {
        console.error('[Telegram] Error in processChannelMessage:', err);
      });
    });

    // ================= Auto-Detect Sikaap Social Group & Commands =================
    this.bot.use(async (ctx, next) => {
      if (ctx.chat && (ctx.chat.type === 'group' || ctx.chat.type === 'supergroup')) {
        const title = (ctx.chat.title || '').trim();
        if (title.includes('سوشال') || title.includes('سیکاپ') || title.toLowerCase().includes('social')) {
          if (config.settings.report_group_id !== String(ctx.chat.id)) {
            config.updateSettings({
              report_group_id: String(ctx.chat.id),
              report_group_title: title
            });
            console.log(`[Telegram] Auto-detected and bound report group: "${title}" (${ctx.chat.id})`);
          }
        }
      }
      await next();
    });

    this.bot.on('my_chat_member', async (ctx) => {
      if (ctx.chat && (ctx.chat.type === 'group' || ctx.chat.type === 'supergroup')) {
        const title = (ctx.chat.title || '').trim();
        if (title.includes('سوشال') || title.includes('سیکاپ') || title.toLowerCase().includes('social')) {
          config.updateSettings({
            report_group_id: String(ctx.chat.id),
            report_group_title: title
          });
          console.log(`[Telegram] Bot status updated in "${title}". Set as daily report destination.`);
        }
      }
    });

    this.bot.command(['setreport', 'set_report'], async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.reply('⛔ شما دسترسی ادمین ندارید.');
      }
      if (ctx.chat.type === 'private') {
        return ctx.reply('⚠️ لطفاً این دستور را در داخل گروه «سیکاپ سوشال» ارسال کنید تا آیدی گروه به عنوان مقصد گزارش تنظیم شود.');
      }
      const title = ctx.chat.title || 'سیکاپ سوشال';
      config.updateSettings({
        report_group_id: String(ctx.chat.id),
        report_group_title: title
      });
      await ctx.reply(
        `✅ <b>گروه با موفقیت به عنوان مقصد گزارش روزانه تنظیم شد!</b>\n\n` +
        `گزارش عملکرد کانال‌ها هر روز رأس ساعت ۱۹:۰۰ در گروه <b>${title}</b> منتشر خواهد شد.\n` +
        `🔹 شناسه گروه: <code>${ctx.chat.id}</code>`,
        { parse_mode: 'HTML' }
      );
    });

    // ================= Manual Report Commands =================
    // 1. Send report directly to group
    const handleSendReportToGroup = async (ctx: any) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.reply('⛔ شما دسترسی ادمین ندارید.');
      }

      // If called inside a group and group id not set yet, bind it
      if (ctx.chat.type === 'group' || ctx.chat.type === 'supergroup') {
        if (!config.settings.report_group_id) {
          config.updateSettings({
            report_group_id: String(ctx.chat.id),
            report_group_title: ctx.chat.title || 'سیکاپ سوشال'
          });
        }
      }

      const destId = (ctx.chat.type === 'group' || ctx.chat.type === 'supergroup')
        ? String(ctx.chat.id)
        : config.settings.report_group_id;

      if (!destId) {
        return ctx.reply(
          '⚠️ <b>آیدی گروه سیکاپ سوشال تنظیم نشده است!</b>\n\n' +
          'لطفاً یا ربات را به گروه اضافه کرده و دستور <code>/setreport</code> را در آن بفرستید، یا این دستور را مستقیماً داخل گروه اجرا کنید.',
          { parse_mode: 'HTML' }
        );
      }

      await ctx.reply('⏳ در حال آماده‌سازی و ارسال گزارش به گروه...');
      const res = await dailyReportScheduler.sendDailyReport(destId);

      if (res.success) {
        const title = config.settings.report_group_title || 'سیکاپ سوشال';
        await ctx.reply(
          `✅ <b>گزارش روزانه با موفقیت به گروه ${title} ارسال شد!</b>`,
          { parse_mode: 'HTML' }
        );
      } else {
        await ctx.reply(`❌ خطا در ارسال گزارش:\n${res.error}`, { parse_mode: 'HTML' });
      }
    };

    // 2. View/preview report right here
    const handlePreviewReportHere = async (ctx: any) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.reply('⛔ شما دسترسی ادمین ندارید.');
      }
      const reportHtml = await statsService.generateReportHtml();
      const kb = new InlineKeyboard().text('🚀 ارسال همین گزارش به گروه سیکاپ سوشال', 'cb:send_report_now');
      await ctx.reply(reportHtml, {
        parse_mode: 'HTML',
        reply_markup: kb
      });
    };

    // Slash Commands
    this.bot.command(['sendreport', 'send_report'], handleSendReportToGroup);
    this.bot.command(['report', 'dailyreport'], handlePreviewReportHere);

    // Natural Persian triggers (text messages without slash)
    this.bot.hears([
      /^(\/)?گزارش(\s*بده)?$/i,
      /^گزارش$/i,
      /^گزارش بده$/i,
      /^گزارش امروز$/i,
      /^وضعیت گزارش$/i
    ], handlePreviewReportHere);

    this.bot.hears([
      /^(\/)?(ارسال_گزارش|ارسال گزارش)(\s*به\s*گروه)?$/i,
      /^گزارش رو بفرست$/i,
      /^گزارش بفرست$/i,
      /^ارسال گزارش$/i
    ], handleSendReportToGroup);

    this.bot.command(['report_status'], async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) return;
      await ctx.reply(this.renderDailyReportHtml(), {
        parse_mode: 'HTML',
        reply_markup: this.getDailyReportKeyboard()
      });
    });

    // ================= Admin PV Commands =================
    this.bot.command(['start', 'admin', 'menu', 'status'], async (ctx) => {
      console.log(`[Telegram CMD] /start received from: @${ctx.from?.username || 'none'} (${ctx.from?.id})`);
      if (!this.isAuthorizedAdmin(ctx.from)) {
        console.warn(`[Telegram CMD] Unauthorized /start attempt from: @${ctx.from?.username || 'none'} (${ctx.from?.id})`);
        try {
          await ctx.reply(
            `⛔ <b>دسترسی غیرمجاز!</b>\n\n` +
            `این ربات خصوصی بوده و فقط برای ادمین‌های مجاز فعال است.\n\n` +
            `🔹 شناسه عددی شما: <code>${ctx.from?.id}</code>\n` +
            `🔹 نام کاربری شما: <code>${ctx.from?.username ? '@' + ctx.from.username : '(ندارد)'}</code>\n\n` +
            `جهت دسترسی، شناسه عددی بالا را در لیست ادمین‌ها وارد کنید.`,
            { parse_mode: 'HTML' }
          );
        } catch (err: any) {
          console.error('[Telegram CMD] Error replying to unauthorized user:', err);
        }
        return;
      }

      const userName = ctx.from?.first_name || 'ادمین';
      const cleanUser = (ctx.from?.username || '').toLowerCase().replace(/^@/, '');

      if (this.isRestrictedAdmin(cleanUser)) {
        const yakashefKb = new InlineKeyboard()
          .text('🌙 ارسال محتوا به یاکاشف الکرب', 'cb:ali_yakashef_guide')
          .row()
          .text('⏰ پست‌های زمان‌بندی‌شده من', 'cb:list_scheduled');

        try {
          if (ctx.chat.type === 'private') {
            await ctx.reply('⌨️ منوی دسترسی سریع پایین صفحه فعال شد.', {
              reply_markup: this.getBottomReplyKeyboard(true)
            });
          }
          await ctx.reply(
            `سلام <b>${userName}</b> عزیز خوش آمدید! 🌸\n\n` +
            `شما دسترسی محتواگذاری برای کانال <b>یاکاشف الکرب</b> را دارید.\n\n` +
            `🔹 کافیست هر ویدیو، عکس، وویس یا فایلی که می‌خواهید را مستقیماً در این چت ارسال نمایید تا به سادگی به صورت فوری یا با <b>زمان‌بندی (تایم‌بندی)</b> در کانال و پیام‌رسان‌های متصل بازنشر شود.`,
            {
              parse_mode: 'HTML',
              reply_markup: yakashefKb
            }
          );
        } catch (err: any) {
          console.error('[Telegram CMD] Error replying to restricted admin:', err);
        }
        return;
      }

      try {
        if (ctx.chat.type === 'private') {
          await ctx.reply('⌨️ منوی سریع پایین صفحه فعال شد.', {
            reply_markup: this.getBottomReplyKeyboard(false)
          });
        }
        await ctx.reply(this.renderMainMenuHtml(userName), {
          parse_mode: 'HTML',
          reply_markup: this.getMainMenuKeyboard()
        });
        console.log(`[Telegram CMD] Main menu sent successfully to @${ctx.from?.username || 'none'} (${ctx.from?.id})`);
      } catch (err: any) {
        console.error('[Telegram CMD] Error sending main menu:', err);
      }
    });

    // ================= Goftino Bot Status Command (/goftino) =================
    this.bot.command(['goftino', 'goftino_status'], async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.reply('⛔ شما دسترسی ادمین ندارید.');
      }
      const cleanUser = (ctx.from?.username || '').toLowerCase().replace(/^@/, '');
      if (this.isRestrictedAdmin(cleanUser)) {
        return ctx.reply('⛔ دسترسی به این بخش ندارید.');
      }
      await this.sendGoftinoStatus(ctx, false);
    });

    // ================= Scheduled Posts Command (/scheduled, /schedule) =================
    this.bot.command(['scheduled', 'schedule', 'queue'], async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.reply('⛔ شما دسترسی ادمین ندارید.');
      }
      await this.showScheduledPostsList(ctx);
    });

    // ================= Channel Management Command (/addchannel, /add_channel) =================
    this.bot.command(['addchannel', 'add_channel', 'newchannel'], async (ctx) => {
      if (!this.isFullAdmin(ctx.from?.username)) {
        return ctx.reply('⛔ شما دسترسی مدیریت کانال‌ها را ندارید.');
      }

      const match = (ctx.match || '').trim();
      if (!match) {
        // Start interactive wizard
        if (ctx.from) {
          this.pendingChannelWizard.set(ctx.from.id, {
            step: 'title',
            data: {},
            timestamp: Date.now()
          });
        }
        const cancelKb = new InlineKeyboard().text('❌ انصراف', 'cb:cancel_wizard');
        return ctx.reply(
          `➕ <b>افزودن کانال جدید برای بازنشر (مرحله ۱ از ۴)</b>\n\n` +
          `لطفاً <b>نام یا عنوان کانال</b> را ارسال کنید (مثال: <code>سیکاپ استایل</code>):\n\n` +
          `💡 <i>همچنین می‌توانید به صورت یکجا با فرمت زیر اضافه کنید:</i>\n` +
          `<code>/addchannel نام_کانال مبدأ_تلگرام مقصد_بله مقصد_روبیکا</code>\n` +
          `مثال:\n` +
          `<code>/addchannel سیکاپ پلاس @sikaapplus @sikaapplus @sikaapplus</code>`,
          { parse_mode: 'HTML', reply_markup: cancelKb }
        );
      }

      // Fast one-line command parsing
      const tokens = match.split(/\s+/);
      const tgIdx = tokens.findIndex(t => t.startsWith('@') || t.startsWith('-100'));

      if (tgIdx === -1 || tgIdx === 0) {
        return ctx.reply(
          `⚠️ <b>فرمت دستور نامعتبر است!</b>\n\n` +
          `فرمت صحیح:\n` +
          `<code>/addchannel نام_کانال مبدأ_تلگرام مقصد_بله مقصد_روبیکا [مقصد_ایتا]</code>\n\n` +
          `مثال:\n` +
          `<code>/addchannel سیکاپ فناوری @sikaaptech @sikaaptech @sikaaptech</code>`,
          { parse_mode: 'HTML' }
        );
      }

      const title = tokens.slice(0, tgIdx).join(' ').trim();
      const tgId = (tokens[tgIdx] || '').trim();
      const baleId = tokens[tgIdx + 1] ? (tokens[tgIdx + 1] || '').trim() : '';
      const rubikaId = tokens[tgIdx + 2] ? (tokens[tgIdx + 2] || '').trim() : '';
      const eitaaId = tokens[tgIdx + 3] ? (tokens[tgIdx + 3] || '').trim() : '';

      const newCh = config.addChannel({
        title,
        telegram_id: tgId,
        bale_id: baleId,
        rubika_id: rubikaId,
        eitaa_id: eitaaId,
        is_active: true
      });

      const kb = new InlineKeyboard()
        .text('🚀 ارسال پست تست به این کانال', `cb:test_post:${newCh.id}`)
        .row()
        .text('🔙 بازگشت به منوی اصلی', 'cb:main_menu');

      await ctx.reply(
        `🎉 <b>کانال جدید با موفقیت اضافه و فعال شد!</b>\n\n` +
        `▫️ <b>نام کانال:</b> <b>${newCh.title}</b>\n` +
        `▫️ <b>مبدأ تلگرام:</b> <code>${newCh.telegram_id}</code>\n` +
        `▫️ <b>مقصد بله:</b> <code>${newCh.bale_id || '(ندارد)'}</code>\n` +
        `▫️ <b>مقصد روبیکا:</b> <code>${newCh.rubika_id || '(ندارد)'}</code>\n` +
        (newCh.eitaa_id ? `▫️ <b>مقصد ایتا:</b> <code>${newCh.eitaa_id}</code>\n` : '') +
        `▫️ <b>وضعیت:</b> 🟢 فعال و در حال رصد آنی`,
        { parse_mode: 'HTML', reply_markup: kb }
      );
    });

    // ================= Image Generation Command (/image, /img, /photo) =================
    this.bot.command(['image', 'img', 'photo', 'art', 'draw'], async (ctx) => {
      const match = (ctx.match || '').trim();
      const replyOptions: any = {
        reply_to_message_id: ctx.message?.message_id
      };
      if ((ctx.message as any)?.message_thread_id) {
        replyOptions.message_thread_id = (ctx.message as any).message_thread_id;
      }

      if (!match) {
        return ctx.reply(
          '🎨 <b>ساخت تصویر با هوش مصنوعی</b>\n\n' +
          'لطفاً بعد از دستور، توضیحات عکسی که می‌خواهید را بنویسید:\n' +
          'مثال:\n' +
          '<code>/image یک گربه فضانورد در فضا با لباس فضایی به سبک واقع‌گرایانه</code>',
          { parse_mode: 'HTML', ...replyOptions }
        );
      }

      try {
        await ctx.replyWithChatAction('upload_photo');
      } catch {}

      const waitMsg = await ctx.reply('🎨 در حال طراحی و ساخت تصویر با هوش مصنوعی، لطفاً چند لحظه صبر کنید...', replyOptions);

      try {
        const result = await geminiService.generateImage(match);
        const inputFile = new InputFile(result.buffer, 'generated.jpg');

        await ctx.replyWithPhoto(inputFile, {
          caption: `✨ <b>تصویر ساخته شده:</b>\n<i>${match}</i>`,
          parse_mode: 'HTML',
          ...replyOptions
        });

        // Delete the temporary wait message
        try {
          await ctx.api.deleteMessage(ctx.chat.id, waitMsg.message_id);
        } catch {}
      } catch (err: any) {
        console.error('[Telegram] Image generation error:', err);
        try {
          await ctx.api.editMessageText(
            ctx.chat.id,
            waitMsg.message_id,
            `❌ متاسفانه در ساخت تصویر مشکلی پیش آمد: ${err?.message || 'خطای سرور'}`
          );
        } catch {
          await ctx.reply(`❌ خطا در ساخت تصویر: ${err?.message || 'خطای سرور'}`, replyOptions);
        }
      }
    });

    // ================= Gemini AI Group Assistant & Channel Wizard =================
    this.bot.on('message:text', async (ctx, next) => {
      const text = ctx.message.text || '';

      // Check custom schedule input in private chat
      if (ctx.chat.type === 'private' && ctx.from && this.isAuthorizedAdmin(ctx.from)) {
        const schedEntry = this.pendingSchedule.get(String(ctx.from.id));
        if (schedEntry) {
          if (text.startsWith('/cancel') || text === 'انصراف' || text === 'لغو') {
            this.pendingSchedule.delete(String(ctx.from.id));
            await ctx.reply('❌ تنظیم زمان‌بندی لغو شد.', {
              reply_markup: new InlineKeyboard().text('🔙 بازگشت به منوی اصلی', 'cb:main_menu')
            });
            return;
          }

          const pending = this.pendingUploads.get(schedEntry.uploadKey);
          if (!pending) {
            this.pendingSchedule.delete(String(ctx.from.id));
            await ctx.reply('⚠️ اطلاعات فایل منقضی شده است. لطفاً فایل را دوباره بفرستید.');
            return;
          }

          let scheduledTime: number | null = null;
          const trimmed = text.trim();
          const now = Date.now();

          // Pattern 1: relative minutes (e.g. "45m" or "45 دقیقه" or "45دقیقه")
          const minMatch = trimmed.match(/^(\d+)\s*(m|دقیقه|min)?$/i);
          if (minMatch && minMatch[1] && (trimmed.includes('m') || trimmed.includes('دقیقه') || trimmed.includes('min'))) {
            const minutes = parseInt(minMatch[1], 10);
            if (minutes > 0) {
              scheduledTime = now + minutes * 60 * 1000;
            }
          }

          // Pattern 2: HH:MM (e.g. "21:30" or "8:00")
          const timeMatch = trimmed.match(/^(\d{1,2})[:：](\d{1,2})$/);
          if (timeMatch && timeMatch[1] && timeMatch[2]) {
            const hour = parseInt(timeMatch[1], 10);
            const minute = parseInt(timeMatch[2], 10);
            if (hour >= 0 && hour < 24 && minute >= 0 && minute < 60) {
              const { dateKey } = statsService.getTehranInfo(new Date());
              let candidate = new Date(`${dateKey}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+03:30`).getTime();
              // If time is in the past for today, schedule for tomorrow
              if (candidate <= now) {
                const tomorrow = new Date(now + 24 * 60 * 60 * 1000);
                const tInfo = statsService.getTehranInfo(tomorrow);
                candidate = new Date(`${tInfo.dateKey}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+03:30`).getTime();
              }
              scheduledTime = candidate;
            }
          }

          // Pattern 3: Full Date & Time (e.g. "2026-10-15 14:30")
          if (!scheduledTime) {
            try {
              const parsed = new Date(trimmed.replace(' ', 'T') + '+03:30').getTime();
              if (!isNaN(parsed) && parsed > now) {
                scheduledTime = parsed;
              }
            } catch {}
          }

          if (!scheduledTime) {
            await ctx.reply(
              `⚠️ <b>فرمت زمان وارد شده نامعتبر است!</b>\n\n` +
              `لطفاً به یکی از فرمت‌های زیر بفرستید:\n` +
              `▫️ فقط ساعت: <code>21:30</code> یا <code>14:00</code>\n` +
              `▫️ بر حسب دقیقه: <code>45 دقیقه</code> یا <code>20m</code>\n` +
              `▫️ تاریخ و ساعت: <code>2026-10-15 15:00</code>\n\n` +
              `یا برای لغو بنویسید <b>انصراف</b>.`,
              { parse_mode: 'HTML' }
            );
            return;
          }

          const scheduledItem = postScheduler.addScheduledPost({
            targetChannelId: schedEntry.targetId,
            mediaType: pending.mediaType,
            fileId: pending.fileId,
            fileName: pending.fileName,
            caption: pending.caption,
            source: `@${ctx.from?.username || ctx.from?.first_name || 'Admin'}`,
            scheduledTime,
            creatorUsername: ctx.from?.username
          });

          this.pendingSchedule.delete(String(ctx.from.id));
          this.pendingUploads.delete(schedEntry.uploadKey);

          const targetTitle = schedEntry.targetId === 'all'
            ? 'تمام کانال‌ها'
            : (config.settings.channels.find(c => c.id === schedEntry.targetId)?.title || schedEntry.targetId);

          const successKb = new InlineKeyboard()
            .text('📋 مشاهده لیست پست‌های زمان‌بندی‌شده', 'cb:list_scheduled')
            .row()
            .text('🔙 بازگشت به منوی اصلی', 'cb:main_menu');

          await ctx.reply(
            `✅ <b>پست با موفقیت در زمان دلخواه شما زمان‌بندی شد!</b>\n\n` +
            `📢 <b>کانال مقصد:</b> <b>${targetTitle}</b>\n` +
            `⏰ <b>زمان انتشار:</b> <code>${scheduledItem.scheduledTimeStr}</code>\n` +
            `🆔 <b>کد رهگیری:</b> <code>${scheduledItem.id}</code>\n\n` +
            `💡 ربات در زمان تنظیم‌شده به صورت خودکار محتوا را منتشر خواهد کرد.`,
            {
              parse_mode: 'HTML',
              reply_markup: successKb
            }
          );
          return;
        }
      }

      // Check channel addition wizard or approval caption edit in private chat
      if (ctx.chat.type === 'private' && ctx.from && this.isAuthorizedAdmin(ctx.from)) {
        const editSession = this.adminEditSessions.get(ctx.from.id);
        if (editSession) {
          if (text.startsWith('/cancel') || text === 'انصراف' || text === 'لغو') {
            this.adminEditSessions.delete(ctx.from.id);
            await ctx.reply('❌ ویرایش متن لغو شد.', {
              reply_markup: new InlineKeyboard().text('🔙 بازگشت به پست', `cb:appr_back:${editSession.approvalId}`)
            });
            return;
          }

          const pending = this.pendingApprovals.get(editSession.approvalId) || botDb.getPendingApproval(editSession.approvalId);
          if (!pending) {
            this.adminEditSessions.delete(ctx.from.id);
            await ctx.reply('⚠️ این پست منقضی شده یا یافت نشد.');
            return;
          }

          if (editSession.platform === 'all') {
            pending.caption = text;
            if (pending.text) pending.text = text;
            if (pending.perPlatformCaptions) {
              pending.perPlatformCaptions.bale = text;
              pending.perPlatformCaptions.rubika = text;
              pending.perPlatformCaptions.eitaa = text;
            }
          } else {
            if (!pending.perPlatformCaptions) {
              const base = pending.caption || pending.text || '';
              pending.perPlatformCaptions = { bale: base, rubika: base, eitaa: base };
            }
            pending.perPlatformCaptions[editSession.platform] = text;
          }

          this.pendingApprovals.set(editSession.approvalId, pending);
          botDb.savePendingApproval(pending);
          this.adminEditSessions.delete(ctx.from.id);

          const platName = editSession.platform === 'all' ? 'همه پیام‌رسان‌ها' : (editSession.platform === 'bale' ? 'بله' : (editSession.platform === 'rubika' ? 'روبیکا' : 'ایتا'));
          await ctx.reply(
            `✅ <b>متن با موفقیت برای (${platName}) ثبت شد!</b>\n\n` +
            `📝 <b>متن ویرایش‌شده:</b>\n` +
            `<i>${text.slice(0, 350)}</i>\n\n` +
            `جهت اقدام نهایی دکمه مورد نظر را انتخاب نمایید:`,
            {
              parse_mode: 'HTML',
              reply_markup: this.getApprovalKeyboard(editSession.approvalId)
            }
          );
          return;
        }

        const wizard = this.pendingChannelWizard.get(ctx.from.id);
        if (wizard) {
          if (text.startsWith('/cancel') || text === 'انصراف' || text === 'لغو') {
            this.pendingChannelWizard.delete(ctx.from.id);
            await ctx.reply('❌ عملیات افزودن کانال لغو شد.', {
              reply_markup: new InlineKeyboard().text('🔙 بازگشت به منوی اصلی', 'cb:main_menu')
            });
            return;
          }

          // Step 1: Channel Title
          if (wizard.step === 'title') {
            const title = text.trim();
            if (!title) {
              await ctx.reply('⚠️ لطفاً یک نام معتبر برای کانال وارد کنید:');
              return;
            }
            wizard.data.title = title;
            wizard.step = 'telegram_id';
            const cancelKb = new InlineKeyboard().text('❌ انصراف', 'cb:cancel_wizard');
            await ctx.reply(
              `✅ نام کانال: <b>${title}</b>\n\n` +
              `📍 <b>مرحله ۲ از ۴: آیدی مبدأ تلگرام</b>\n\n` +
              `لطفاً آیدی کانال تلگرام مبدأ را بفرستید:\n` +
              `مثال: <code>@sikaaphealth</code> یا <code>-1001234567890</code>`,
              { parse_mode: 'HTML', reply_markup: cancelKb }
            );
            return;
          }

          // Step 2: Source Telegram Handle
          if (wizard.step === 'telegram_id') {
            let tgId = text.trim();
            if (!tgId.startsWith('@') && !tgId.startsWith('-')) {
              tgId = `@${tgId}`;
            }
            wizard.data.telegram_id = tgId;
            wizard.step = 'bale_id';
            const cancelKb = new InlineKeyboard().text('❌ انصراف', 'cb:cancel_wizard');
            await ctx.reply(
              `✅ مبدأ تلگرام: <code>${tgId}</code>\n\n` +
              `📍 <b>مرحله ۳ از ۴: آیدی مقصد در پیام‌رسان بله (Bale)</b>\n\n` +
              `لطفاً آیدی کانال مقصد در بله را بفرستید (مثال: <code>@sikaaphealth</code>):\n` +
              `<i>اگر این کانال به بله فوروارد نمی‌شود، عدد <code>-</code> یا کلمه <b>ندارد</b> را بفرستید.</i>`,
              { parse_mode: 'HTML', reply_markup: cancelKb }
            );
            return;
          }

          // Step 3: Destination Bale Handle
          if (wizard.step === 'bale_id') {
            const inputVal = text.trim();
            wizard.data.bale_id = (inputVal === '-' || inputVal.toLowerCase() === 'none' || inputVal === 'ندارد') ? '' : inputVal;
            wizard.step = 'rubika_id';
            const cancelKb = new InlineKeyboard().text('❌ انصراف', 'cb:cancel_wizard');
            await ctx.reply(
              `✅ مقصد بله: <code>${wizard.data.bale_id || '(ندارد)'}</code>\n\n` +
              `📍 <b>مرحله ۴ از ۴: آیدی مقصد در روبیکا (Rubika)</b>\n\n` +
              `لطفاً آیدی کانال مقصد در روبیکا را بفرستید (مثال: <code>@sikaaphealth</code>):\n` +
              `<i>اگر این کانال به روبیکا فوروارد نمی‌شود، عدد <code>-</code> یا کلمه <b>ندارد</b> را بفرستید.</i>`,
              { parse_mode: 'HTML', reply_markup: cancelKb }
            );
            return;
          }

          // Step 4: Destination Rubika Handle
          if (wizard.step === 'rubika_id') {
            const inputVal = text.trim();
            wizard.data.rubika_id = (inputVal === '-' || inputVal.toLowerCase() === 'none' || inputVal === 'ندارد') ? '' : inputVal;

            // Complete and save!
            const added = config.addChannel({
              title: wizard.data.title || 'کانال جدید',
              telegram_id: wizard.data.telegram_id || '',
              bale_id: wizard.data.bale_id || '',
              rubika_id: wizard.data.rubika_id || '',
              is_active: true
            });

            this.pendingChannelWizard.delete(ctx.from.id);

            const successKb = new InlineKeyboard()
              .text('🚀 ارسال پست تست به این کانال', `cb:test_post:${added.id}`)
              .row()
              .text('🔙 بازگشت به منوی اصلی', 'cb:main_menu');

            await ctx.reply(
              `🎉 <b>کانال جدید با موفقیت اضافه و فعال شد!</b>\n\n` +
              `▫️ <b>نام کانال:</b> <b>${added.title}</b>\n` +
              `▫️ <b>مبدأ تلگرام:</b> <code>${added.telegram_id}</code>\n` +
              `▫️ <b>مقصد بله:</b> <code>${added.bale_id || '(ندارد)'}</code>\n` +
              `▫️ <b>مقصد روبیکا:</b> <code>${added.rubika_id || '(ندارد)'}</code>\n` +
              `▫️ <b>وضعیت بازنشر:</b> 🟢 فعال و در حال رصد آنی\n\n` +
              `از این پس تمام پست‌ها و مدیاهای ارسالی در کانال مبدأ تلگرام، به طور خودکار به مقاصد بالا بازنشر خواهند شد.`,
              { parse_mode: 'HTML', reply_markup: successKb }
            );
            return;
          }

          // Edit Eitaa Token for an existing channel
          if (wizard.step === 'edit_eitaa_token' && wizard.channelId) {
            const ch = config.settings.channels.find(c => c.id === wizard.channelId);
            if (!ch) {
              this.pendingChannelWizard.delete(ctx.from.id);
              await ctx.reply('❌ کانال مورد نظر یافت نشد.');
              return;
            }

            const inputVal = text.trim();
            if (inputVal !== 'بعدی' && inputVal.toLowerCase() !== 'skip') {
              if (inputVal === '-' || inputVal.toLowerCase() === 'none' || inputVal === 'حذف') {
                delete ch.eitaa_token;
              } else {
                ch.eitaa_token = inputVal;
              }
              config.save();
            }

            // Ask for eitaa_id next if it is empty or user wants to set it
            if (!ch.eitaa_id) {
              wizard.step = 'edit_eitaa_id';
              wizard.timestamp = Date.now();
              const cancelKb = new InlineKeyboard().text('❌ انصراف', 'cb:cancel_wizard');
              await ctx.reply(
                `✅ توکن ایتا برای <b>${ch.title}</b> ذخیره شد.\n\n` +
                `🟠 آیدی کانال مقصد در ایتا هنوز برای <b>${ch.title}</b> تنظیم نشده است.\n` +
                `لطفاً آیدی کانال مقصد در ایتا را بفرستید (مثال: <code>@sikaapfood</code>):\n` +
                `<i>(اگر فعلاً نمی‌خواهید تنظیم کنید، <code>-</code> را بفرستید)</i>`,
                { parse_mode: 'HTML', reply_markup: cancelKb }
              );
              return;
            }

            this.pendingChannelWizard.delete(ctx.from.id);
            const doneKb = new InlineKeyboard()
              .text('🚀 ارسال پست تست', `cb:test_post:${ch.id}`)
              .text('📋 بازگشت به کانال', `cb:ch:${ch.id}`);
            await ctx.reply(
              `✅ تنظیمات ایتای کانال <b>${ch.title}</b> با موفقیت به‌روزرسانی شد.\n` +
              `🟠 <b>مقصد ایتا:</b> <code>${ch.eitaa_id || '(ندارد)'}</code>\n` +
              `🔑 <b>توکن اختصاصی:</b> ${ch.eitaa_token ? `<code>${ch.eitaa_token.slice(0, 12)}...</code>` : '(پیش‌فرض سراسری)'}`,
              { parse_mode: 'HTML', reply_markup: doneKb }
            );
            return;
          }

          // Edit Eitaa Channel ID for an existing channel
          if (wizard.step === 'edit_eitaa_id' && wizard.channelId) {
            const ch = config.settings.channels.find(c => c.id === wizard.channelId);
            if (!ch) {
              this.pendingChannelWizard.delete(ctx.from.id);
              await ctx.reply('❌ کانال مورد نظر یافت نشد.');
              return;
            }

            const inputVal = text.trim();
            if (inputVal === '-' || inputVal.toLowerCase() === 'none' || inputVal === 'ندارد') {
              ch.eitaa_id = '';
            } else {
              ch.eitaa_id = inputVal.startsWith('@') || inputVal.startsWith('-') ? inputVal : `@${inputVal}`;
            }
            config.save();
            this.pendingChannelWizard.delete(ctx.from.id);

            const doneKb = new InlineKeyboard()
              .text('🚀 ارسال پست تست', `cb:test_post:${ch.id}`)
              .text('📋 بازگشت به کانال', `cb:ch:${ch.id}`);
            await ctx.reply(
              `✅ تنظیمات ایتای کانال <b>${ch.title}</b> با موفقیت ذخیره شد.\n` +
              `🟠 <b>مقصد ایتا:</b> <code>${ch.eitaa_id || '(ندارد)'}</code>\n` +
              `🔑 <b>توکن اختصاصی:</b> ${ch.eitaa_token ? `<code>${ch.eitaa_token.slice(0, 12)}...</code>` : '(پیش‌فرض سراسری)'}`,
              { parse_mode: 'HTML', reply_markup: doneKb }
            );
            return;
          }
        }
      }

      // Skip slash commands (handled by bot.command)
      if (text.startsWith('/')) {
        return next();
      }

      // Handle persistent bottom reply keyboard buttons in private chat
      if (ctx.chat.type === 'private' && this.isAuthorizedAdmin(ctx.from)) {
        const cleanU = (ctx.from?.username || '').toLowerCase().replace(/^@/, '');
        const isRestr = this.isRestrictedAdmin(cleanU);
        const uName = ctx.from?.first_name || 'ادمین';

        if (!isRestr) {
          if (text === '🏠 منوی اصلی') {
            await ctx.reply(this.renderMainMenuHtml(uName), { parse_mode: 'HTML', reply_markup: this.getMainMenuKeyboard() });
            return;
          }
          if (text === '📢 کانال‌ها') {
            await ctx.reply(this.renderChannelsMenuHtml(), { parse_mode: 'HTML', reply_markup: this.getChannelsMenuKeyboard() });
            return;
          }
          if (text === '⚙️ تنظیمات') {
            await ctx.reply(this.renderSettingsMenuHtml(), { parse_mode: 'HTML', reply_markup: this.getSettingsMenuKeyboard() });
            return;
          }
          if (text === '📊 گزارش امروز') {
            await ctx.reply(this.renderDailyReportHtml(), { parse_mode: 'HTML', reply_markup: this.getDailyReportKeyboard() });
            return;
          }
          if (text === '⏰ زمان‌بندی‌ها') {
            await this.showScheduledPostsList(ctx, false);
            return;
          }
          if (text === '🤖 هوش مصنوعی') {
            await ctx.reply(this.renderAiSettingsHtml(), { parse_mode: 'HTML', reply_markup: this.getAiSettingsKeyboard() });
            return;
          }
          if (text === '💬 بات گفتینو') {
            const waitMsg = await ctx.reply('🔄 در حال بررسی وضعیت بات گفتینو...');
            const msg = await this.getGoftinoStatusText();
            await ctx.api.editMessageText(ctx.chat.id, waitMsg.message_id, msg, {
              parse_mode: 'HTML',
              reply_markup: new InlineKeyboard().text('🔄 بررسی مجدد', 'cb:goftino_status').text('🔙 منوی اصلی', 'cb:main_menu')
            }).catch(() => {});
            return;
          }
          if (text === '📡 تست اتصال') {
            const waitMsg = await ctx.reply('🔄 در حال بررسی اتصال پیام‌رسان‌ها...');
            const res = await dispatcher.testAllConnections();
            const bStatus = res.bale.success ? `🟢 متصل (${res.bale.message_id})` : `🔴 خطا: ${res.bale.error}`;
            const rStatus = res.rubika.success ? `🟢 متصل (${res.rubika.message_id})` : `🔴 خطا: ${res.rubika.error}`;
            const eStatus = res.eitaa.success ? `🟢 متصل (${res.eitaa.message_id})` : `🔴 خطا: ${res.eitaa.error}`;
            const msg = `📊 <b>نتیجه تست بلادرنگ پیام‌رسان‌ها:</b>\n\n🍃 <b>بله:</b> ${bStatus}\n🟣 <b>روبیکا:</b> ${rStatus}\n🟠 <b>ایتا:</b> ${eStatus}`;
            await ctx.api.editMessageText(ctx.chat.id, waitMsg.message_id, msg, { parse_mode: 'HTML', reply_markup: this.getMainMenuKeyboard() }).catch(() => {});
            return;
          }
          if (text === '📜 لاگ‌ها') {
            const history = dispatcher.getRecentHistory(5);
            let msg = '📜 <b>آخرین پیام‌های بازنشر شده:</b>\n\n';
            if (history.length === 0) msg += 'هنوز پیامی بازنشر نشده است.\n';
            else {
              for (const item of history) {
                const b = item.results.bale?.success ? '✅' : '❌';
                const r = item.results.rubika?.success ? '✅' : '❌';
                msg += `⏰ ${item.timestamp}\n📢 <b>${item.channel_name}</b>\n💬 ${item.content_preview}\nنتیجه: بله: ${b} | روبیکا: ${r}\n────────────────\n`;
              }
            }
            await ctx.reply(msg, { parse_mode: 'HTML', reply_markup: new InlineKeyboard().text('🔙 منوی اصلی', 'cb:main_menu') });
            return;
          }
        } else {
          if (text === '⏰ پست‌های زمان‌بندی‌شده من') {
            await this.showScheduledPostsList(ctx, false);
            return;
          }
          if (text === '🌙 راهنمای یاکاشف') {
            await ctx.reply(
              `🌙 <b>راهنمای ارسال محتوا به یاکاشف الکرب</b>\n\nکافیست عکس، ویدیو، فایل یا متن را مستقیماً در همین چت بفرستید و سپس گزینه <b>ارسال فوری</b> یا <b>زمان‌بندی</b> را انتخاب کنید.`,
              { parse_mode: 'HTML' }
            );
            return;
          }
        }
      }

      const botUsername = (ctx.me?.username || 'bot').toLowerCase().replace(/^@/, '');
      const botId = ctx.me?.id || 0;
      const textLower = text.toLowerCase();

      // Check if bot was explicitly tagged or mentioned
      const hasUsernameInText = textLower.includes(`@${botUsername}`) || textLower.includes(botUsername);
      const hasBotNameInText =
        Boolean(textLower.match(/(?:ادمین|بات|ربات)[\s_]*(?:سیکاپ|سبکاپ|sikaap)/i)) ||
        Boolean(textLower.match(/(?:سیکاپ|سبکاپ|sikaap)[\s_]*(?:ادمین|بات|ربات|admin|bot)/i)) ||
        textLower.includes('ادمین سیکاپ') ||
        textLower.includes('سیکاپ ادمین') ||
        textLower.includes('ادمین بات');

      const hasMentionEntity = Boolean(ctx.message.entities?.some(e => {
        if (e.type === 'mention') {
          const mentionText = text.substring(e.offset, e.offset + e.length).toLowerCase().replace(/^@/, '');
          return mentionText === botUsername;
        }
        if (e.type === 'text_mention') {
          return (e as any).user?.id === botId || (e as any).user?.username?.toLowerCase()?.replace(/^@/, '') === botUsername;
        }
        return false;
      }));

      // Check if message is a reply to a message sent by this bot
      const replyFromId = ctx.message.reply_to_message?.from?.id;
      const replyFromUsername = ctx.message.reply_to_message?.from?.username?.toLowerCase()?.replace(/^@/, '');
      const isReplyToBot = replyFromId === botId || replyFromUsername === botUsername;

      const isGroup = ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';
      const isMentioned = hasUsernameInText || hasBotNameInText || hasMentionEntity;

      const senderName = ctx.from?.first_name
        ? `${ctx.from.first_name}${ctx.from.last_name ? ' ' + ctx.from.last_name : ''}`
        : (ctx.from?.username ? `@${ctx.from.username}` : 'همکار گرامی');

      console.log(`[Telegram Group Msg] Chat: "${ctx.chat?.title || ctx.chat?.id}" | From: "${senderName}" | Mentioned: ${isMentioned} | Reply: ${isReplyToBot} | Text: "${text.slice(0, 60)}"`);

      // In groups: ONLY respond when explicitly tagged/mentioned or replied directly to this bot's own message.
      // In private: respond to authorized admins who talk to the bot.
      if (!isGroup) {
        if (!this.isAuthorizedAdmin(ctx.from)) {
          await ctx.reply(
            `⛔ <b>دسترسی غیرمجاز!</b>\n\n` +
            `🔹 شناسه عددی شما: <code>${ctx.from?.id}</code>\n` +
            `🔹 نام کاربری شما: <code>${ctx.from?.username ? '@' + ctx.from.username : '(ندارد)'}</code>\n\n` +
            `جهت فعال‌سازی دسترسی، این شناسه را به عنوان ادمین ثبت کنید.`,
            { parse_mode: 'HTML' }
          );
          return;
        }
      } else {
        if (!isMentioned && !isReplyToBot) {
          return next();
        }
      }

      const replyOptions: any = {
        reply_to_message_id: ctx.message.message_id
      };
      if ((ctx.message as any).message_thread_id) {
        replyOptions.message_thread_id = (ctx.message as any).message_thread_id;
      }

      if (!geminiService.isEnabled()) {
        if (isMentioned || isReplyToBot) {
          try {
            await ctx.reply('⚠️ هوش مصنوعی «ادمین سیکاپ» هنوز فعال نشده یا کلید API تنظیم نشده است.', replyOptions);
          } catch {
            await ctx.reply('⚠️ هوش مصنوعی «ادمین سیکاپ» هنوز فعال نشده یا کلید API تنظیم نشده است.');
          }
        }
        return;
      }

      // Clean the @mention from the question so Gemini receives the clean query
      const cleanedPrompt = text
        .replace(new RegExp(`@?${botUsername}\\b`, 'gi'), '')
        .replace(/(?:ادمین|بات|ربات)[\s_]*(?:سیکاپ|سبکاپ|sikaap)/gi, '')
        .replace(/(?:سیکاپ|سبکاپ|sikaap)[\s_]*(?:ادمین|بات|ربات|admin|bot)/gi, '')
        .replace(/ادمین\s+بات/gi, '')
        .trim();

      // If user just tagged the bot without any message
      if (!cleanedPrompt) {
        const welcomeText = 'جانم؟ در خدمتم! 😄 بگو چطور می‌تونم کمکت کنم؟';
        try {
          await ctx.reply(welcomeText, { parse_mode: 'HTML', ...replyOptions });
        } catch {
          await ctx.reply(welcomeText, { parse_mode: 'HTML' });
        }
        return;
      }

      // Check if user is asking in natural language to generate/draw an image
      const isImageRequest =
        Boolean(cleanedPrompt.match(/(?:عکس|تصویر|نقاشی)\s*(?:از|یه|یک)?\s*(.+?)\s*(?:بساز|بکش|طراحی کن|تولید کن)/i)) ||
        Boolean(cleanedPrompt.match(/(?:برام|واسم)\s*(?:عکس|تصویر|نقاشی)\s*(.+?)\s*(?:بساز|بکش|طراحی کن)/i));

      if (isImageRequest) {
        const promptMatch = cleanedPrompt
          .replace(/^(?:لطفاً|لطفا|میشه|میتونی)?\s*/i, '')
          .replace(/(?:عکس|تصویر|نقاشی)\s*(?:از|یه|یک)?\s*/i, '')
          .replace(/\s*(?:بساز|بکش|طراحی کن|تولید کن).*$/i, '')
          .trim();

        const imagePrompt = promptMatch || cleanedPrompt;

        try {
          await ctx.replyWithChatAction('upload_photo');
        } catch {}

        const waitMsg = await ctx.reply('🎨 در حال ساخت تصویر، چند لحظه صبر کنید...', replyOptions);

        try {
          const result = await geminiService.generateImage(imagePrompt);
          const inputFile = new InputFile(result.buffer, 'generated.jpg');

          await ctx.replyWithPhoto(inputFile, {
            caption: `✨ <b>تصویر ساخته شده:</b>\n<i>${imagePrompt}</i>`,
            parse_mode: 'HTML',
            ...replyOptions
          });

          try {
            await ctx.api.deleteMessage(ctx.chat.id, waitMsg.message_id);
          } catch {}
          return;
        } catch (err: any) {
          console.error('[Telegram] Image generation error from chat:', err);
          try {
            await ctx.api.editMessageText(
              ctx.chat.id,
              waitMsg.message_id,
              `❌ متاسفانه در ساخت تصویر مشکلی پیش آمد: ${err?.message || 'خطا در ارتباط با هوش مصنوعی'}`
            );
          } catch {}
          return;
        }
      }

      // Send typing status in Telegram while Gemini thinks
      try {
        await ctx.replyWithChatAction('typing');
      } catch {}

      const replyToText = ctx.message.reply_to_message && 'text' in ctx.message.reply_to_message
        ? (ctx.message.reply_to_message as any).text
        : undefined;

      // Include channel stats summary if user is asking about posts, channels, or stats
      let channelSummary: string | undefined;
      if (text.includes('کانال') || text.includes('پست') || text.includes('گزارش') || text.includes('امروز') || text.includes('آمار')) {
        try {
          const stats = statsService.getDayStats();
          channelSummary = `تعداد کل پست‌های امروز: ${stats.total_posts}\nجزئیات کانال‌ها:\n` +
            Object.values(stats.channels).map((c: any) => `- ${c.channel_title}: ${c.total_posts} پست (روزهای متوالی بدون پست: ${c.consecutive_empty_days})`).join('\n');
        } catch {}
      }

      try {
        const aiReply = await geminiService.generateReply(cleanedPrompt, {
          chatId: ctx.chat.id,
          senderName,
          replyToText,
          channelSummary
        });

        // Split into chunks if exceeds Telegram 4000 characters limit
        if (aiReply.length > 4000) {
          for (let i = 0; i < aiReply.length; i += 4000) {
            const chunk = aiReply.substring(i, i + 4000);
            try {
              await ctx.reply(chunk, i === 0 ? replyOptions : undefined);
            } catch {
              await ctx.reply(chunk);
            }
          }
        } else {
          try {
            await ctx.reply(aiReply, replyOptions);
          } catch {
            await ctx.reply(aiReply);
          }
        }
      } catch (err: any) {
        console.error('[Telegram] Error generating or sending Gemini reply:', err);
        try {
          await ctx.reply('⚠️ متاسفانه در دریافت پاسخ از هوش مصنوعی خطایی رخ داد. لطفاً دوباره امتحان کنید.', replyOptions);
        } catch {
          await ctx.reply('⚠️ متاسفانه در دریافت پاسخ از هوش مصنوعی خطایی رخ داد. لطفاً دوباره امتحان کنید.');
        }
      }
    });


    // ================= Admin PV Media Uploader (Video/Photo to Yakashef & Channels) =================
    this.bot.on(['message:video', 'message:photo', 'message:document', 'message:animation', 'message:voice', 'message:audio'], async (ctx, next) => {
      // Only process for authorized admins in private chat
      if (ctx.chat.type !== 'private') {
        return next();
      }

      if (!this.isAuthorizedAdmin(ctx.from)) {
        await ctx.reply('⛔ شما دسترسی ادمین ندارید.');
        return;
      }

      const msg = ctx.message as any;
      let mediaType = 'video';
      let fileId = '';
      let defaultFileName = 'video.mp4';

      if (msg.video) {
        mediaType = 'video';
        fileId = msg.video.file_id;
        defaultFileName = msg.video.file_name || 'video.mp4';
      } else if (msg.photo && Array.isArray(msg.photo) && msg.photo.length > 0) {
        mediaType = 'photo';
        fileId = msg.photo[msg.photo.length - 1].file_id;
        defaultFileName = 'photo.jpg';
      } else if (msg.document) {
        mediaType = 'document';
        fileId = msg.document.file_id;
        defaultFileName = msg.document.file_name || 'file';
      } else if (msg.animation) {
        mediaType = 'animation';
        fileId = msg.animation.file_id;
        defaultFileName = msg.animation.file_name || 'animation.mp4';
      } else if (msg.audio) {
        mediaType = 'audio';
        fileId = msg.audio.file_id;
        defaultFileName = msg.audio.file_name || 'audio.mp3';
      } else if (msg.voice) {
        mediaType = 'voice';
        fileId = msg.voice.file_id;
        defaultFileName = 'voice.ogg';
      }

      if (!fileId) {
        return next();
      }

      const uploadKey = `${ctx.from.id}_${Date.now()}`;
      this.pendingUploads.set(uploadKey, {
        mediaType,
        fileId,
        fileName: defaultFileName,
        caption: msg.caption || '',
        date: Date.now()
      });

      // Cleanup pending uploads older than 1 hour
      const oneHourAgo = Date.now() - 3600000;
      for (const [k, v] of this.pendingUploads.entries()) {
        if (v.date < oneHourAgo) this.pendingUploads.delete(k);
      }

      const mediaFa = mediaType === 'video' ? 'ویدیو' : (mediaType === 'photo' ? 'تصویر' : (mediaType === 'voice' || mediaType === 'audio' ? 'صوت' : 'فایل'));

      const usernameClean = (ctx.from.username || '').toLowerCase().replace(/^@/, '');
      const isRestricted = this.isRestrictedAdmin(usernameClean);

      const kb = new InlineKeyboard();
      for (let i = 0; i < config.settings.channels.length; i++) {
        const ch = config.settings.channels[i];
        if (!ch) continue;
        if (isRestricted && ch.id !== 'yakashef') continue; // restricted admin is restricted to yakashef

        let icon = '📢';
        if (ch.id === 'health') icon = '🏥';
        else if (ch.id === 'food') icon = '🍔';
        else if (ch.id === 'farayad') icon = '📚';
        else if (ch.id === 'yakashef') icon = '🌙';

        kb.text(`${icon} ${ch.title}`, `cb:up:${ch.id}:${uploadKey}`);
        if (i % 2 === 1) kb.row();
      }
      if (config.settings.channels.length % 2 !== 0 && !isRestricted) kb.row();

      if (!isRestricted) {
        kb.text('🌐 تمام کانال‌ها', `cb:up:all:${uploadKey}`).row();
      }
      kb.text('❌ انصراف', `cb:up:cancel:${uploadKey}`);

      await ctx.reply(
        `📥 <b>${mediaFa} جدید دریافت شد!</b>\n\n` +
        (msg.caption ? `📝 <b>کپشن:</b>\n<i>${msg.caption.slice(0, 180)}</i>\n\n` : '') +
        `👇 این محتوا به کدام کانال(ها) آپلود و بازنشر شود؟`,
        {
          parse_mode: 'HTML',
          reply_to_message_id: msg.message_id,
          reply_markup: kb
        }
      );
    });

    // Step 2 of Upload: Select Immediate or Scheduled
    this.bot.callbackQuery(/^cb:up:(.+):(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }

      const targetId = String(ctx.match[1] || '');
      const uploadKey = String(ctx.match[2] || '');

      if (targetId === 'cancel') {
        this.pendingUploads.delete(uploadKey);
        await ctx.answerCallbackQuery({ text: 'عملیات ارسال لغو شد.' });
        try {
          await ctx.editMessageText('❌ ارسال محتوا لغو شد.');
        } catch {}
        return;
      }

      if (!this.isChannelAllowedForUser(ctx.from?.username, targetId)) {
        return ctx.answerCallbackQuery({ text: '⛔ شما فقط دسترسی ارسال برای کانال یاکاشف الکرب را دارید.', show_alert: true });
      }

      const pending = this.pendingUploads.get(uploadKey);
      if (!pending) {
        return ctx.answerCallbackQuery({
          text: '⚠️ مهلت ارسال این محتوا منقضی شده است. لطفاً فایل را دوباره بفرستید.',
          show_alert: true
        });
      }

      await ctx.answerCallbackQuery();

      const targetTitle = targetId === 'all'
        ? 'تمام کانال‌ها'
        : (config.settings.channels.find(c => c.id === targetId)?.title || targetId);

      const actionKb = new InlineKeyboard()
        .text('⚡ ارسال فوری (هم‌اکنون)', `cb:send_now:${targetId}:${uploadKey}`)
        .row()
        .text('⏰ زمان‌بندی ارسال (تایم‌بندی)', `cb:sched_menu:${targetId}:${uploadKey}`)
        .row()
        .text('🔙 انصراف', `cb:up:cancel:${uploadKey}`);

      try {
        await ctx.editMessageText(
          `🎯 <b>کانال مقصد:</b> <b>${targetTitle}</b>\n\n` +
          `نحوه ارسال این محتوا را انتخاب کنید:\n` +
          `▫️ <b>ارسال فوری:</b> همین لحظه دانلود و به کانال‌های مقصد ارسال می‌گردد.\n` +
          `▫️ <b>زمان‌بندی ارسال:</b> در تاریخ یا ساعت دلخواه شما به طور خودکار منتشر می‌شود.`,
          {
            parse_mode: 'HTML',
            reply_markup: actionKb
          }
        );
      } catch {}
    });

    // Immediate Broadcast Execution
    this.bot.callbackQuery(/^cb:send_now:(.+):(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }

      const targetId = String(ctx.match[1] || '');
      const uploadKey = String(ctx.match[2] || '');

      if (!this.isChannelAllowedForUser(ctx.from?.username, targetId)) {
        return ctx.answerCallbackQuery({ text: '⛔ دسترسی غیرمجاز برای این کانال.', show_alert: true });
      }

      const pending = this.pendingUploads.get(uploadKey);
      if (!pending) {
        return ctx.answerCallbackQuery({
          text: '⚠️ مهلت ارسال این محتوا منقضی شده است. لطفاً فایل را دوباره بفرستید.',
          show_alert: true
        });
      }

      await ctx.answerCallbackQuery({ text: '⏳ در حال دانلود از تلگرام و آپلود به کانال‌ها...' });

      try {
        await ctx.editMessageText(
          '⏳ <b>در حال دانلود از سرور تلگرام و آپلود به کانال‌های مقصد...</b>\n\n' +
          'لطفاً چند لحظه شکیبا باشید (مدت زمان بسته به حجم فایل متغیر است)...',
          { parse_mode: 'HTML' }
        );
      } catch {}

      try {
        const { filePath, fileName } = await this.downloadTelegramFileStream(pending.fileId);
        const resolvedFileName = pending.fileName || fileName;

        const targetChannels = targetId === 'all'
          ? config.settings.channels.filter(c => c.is_active)
          : config.settings.channels.filter(c => c.id === targetId);

        if (targetChannels.length === 0) {
          try {
            await ctx.editMessageText('❌ کانال مقصد یافت نشد یا غیرفعال است.');
          } catch {}
          return;
        }

        const reportLines: string[] = [];

        for (const ch of targetChannels) {
          // Immediately record channel post in daily statistics
          statsService.recordChannelPost({
            channel: ch,
            mediaType: pending.mediaType,
            postId: `pv_${Date.now()}`
          });

          const results = await dispatcher.broadcastForChannel({
            channel: ch,
            mediaType: pending.mediaType,
            filePath,
            fileName: resolvedFileName,
            caption: pending.caption || '',
            source: `@${ctx.from?.username || ctx.from?.first_name || 'Admin'}`
          });

          const bRes = ch.bale_id ? (results.bale?.success ? '✅ بله' : `❌ بله (${results.bale?.error || 'خطا'})`) : '';
          const rRes = ch.rubika_id ? (results.rubika?.success ? '✅ روبیکا' : `❌ روبیکا (${results.rubika?.error || 'خطا'})`) : '';
          const eRes = ch.eitaa_id && config.settings.enable_eitaa && (ch.eitaa_token || config.settings.eitaa_token)
            ? (results.eitaa?.success ? '✅ ایتا' : `❌ ایتا`)
            : '';

          const parts = [bRes, rRes, eRes].filter(Boolean).join(' | ');
          reportLines.push(`▫️ <b>${ch.title}:</b> ${parts}`);
        }

        this.pendingUploads.delete(uploadKey);

        const summaryText =
          `✅ <b>محتوا با موفقیت آپلود و منتشر شد!</b>\n\n` +
          reportLines.join('\n') + `\n\n` +
          `📊 این محتوا در آمار کانال ثبت شده و در گزارش ساعت ۱۹:۰۰ لحاظ می‌شود.`;

        try {
          await ctx.editMessageText(summaryText, { parse_mode: 'HTML' });
        } catch {
          await ctx.reply(summaryText, { parse_mode: 'HTML' });
        }
      } catch (err: any) {
        console.error('[Telegram PV Upload] Error:', err);
        try {
          await ctx.editMessageText(`❌ خطا در آپلود محتوا:\n${err.message || String(err)}`);
        } catch {}
      }
    });

    // Scheduled Post Options Menu
    this.bot.callbackQuery(/^cb:sched_menu:(.+):(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }

      const targetId = String(ctx.match[1] || '');
      const uploadKey = String(ctx.match[2] || '');

      const targetTitle = targetId === 'all'
        ? 'تمام کانال‌ها'
        : (config.settings.channels.find(c => c.id === targetId)?.title || targetId);

      const kb = new InlineKeyboard()
        .text('⏳ ۱۵ دقیقه بعد', `cb:sched_set:${targetId}:${uploadKey}:15m`)
        .text('⏳ ۳۰ دقیقه بعد', `cb:sched_set:${targetId}:${uploadKey}:30m`)
        .row()
        .text('⏳ ۱ ساعت بعد', `cb:sched_set:${targetId}:${uploadKey}:1h`)
        .text('⏳ ۲ ساعت بعد', `cb:sched_set:${targetId}:${uploadKey}:2h`)
        .row()
        .text('🌅 فردا ساعت ۱۰:۰۰ صبح', `cb:sched_set:${targetId}:${uploadKey}:tomorrow_10`)
        .row()
        .text('🌆 فردا ساعت ۱۸:۰۰ عصر', `cb:sched_set:${targetId}:${uploadKey}:tomorrow_18`)
        .row()
        .text('✍️ تنظیم دستی زمان (پیام متنی)', `cb:sched_custom:${targetId}:${uploadKey}`)
        .row()
        .text('🔙 بازگشت', `cb:up:${targetId}:${uploadKey}`);

      await ctx.answerCallbackQuery();
      try {
        await ctx.editMessageText(
          `⏰ <b>تنظیم زمان‌بندی ارسال محتوا</b>\n\n` +
          `📢 <b>کانال مقصد:</b> <b>${targetTitle}</b>\n\n` +
          `یکی از زمان‌های پیشنهادی زیر را انتخاب کنید یا گزینه <b>«تنظیم دستی زمان»</b> را بزنید:`,
          {
            parse_mode: 'HTML',
            reply_markup: kb
          }
        );
      } catch {}
    });

    // Preset Schedule Execution
    this.bot.callbackQuery(/^cb:sched_set:(.+):(.+):(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }

      const targetId = String(ctx.match[1] || '');
      const uploadKey = String(ctx.match[2] || '');
      const preset = String(ctx.match[3] || '');

      if (!this.isChannelAllowedForUser(ctx.from?.username, targetId)) {
        return ctx.answerCallbackQuery({ text: '⛔ دسترسی غیرمجاز برای این کانال.', show_alert: true });
      }

      const pending = this.pendingUploads.get(uploadKey);
      if (!pending) {
        return ctx.answerCallbackQuery({
          text: '⚠️ اطلاعات این محتوا منقضی شده است.',
          show_alert: true
        });
      }

      let scheduledTimestamp = Date.now();
      const now = Date.now();

      if (preset === '15m') {
        scheduledTimestamp = now + 15 * 60 * 1000;
      } else if (preset === '30m') {
        scheduledTimestamp = now + 30 * 60 * 1000;
      } else if (preset === '1h') {
        scheduledTimestamp = now + 60 * 60 * 1000;
      } else if (preset === '2h') {
        scheduledTimestamp = now + 2 * 60 * 60 * 1000;
      } else if (preset === 'tomorrow_10' || preset === 'tomorrow_18') {
        const targetHour = preset === 'tomorrow_10' ? 10 : 18;
        // Calculate tomorrow in Tehran time
        const tomorrow = new Date(now + 24 * 60 * 60 * 1000);
        const { dateKey } = statsService.getTehranInfo(tomorrow);
        const targetUtc = new Date(`${dateKey}T${String(targetHour).padStart(2, '0')}:00:00+03:30`).getTime();
        scheduledTimestamp = isNaN(targetUtc) ? (now + 24 * 60 * 60 * 1000) : targetUtc;
      }

      const scheduledItem = postScheduler.addScheduledPost({
        targetChannelId: targetId,
        mediaType: pending.mediaType,
        fileId: pending.fileId,
        fileName: pending.fileName,
        caption: pending.caption,
        source: `@${ctx.from?.username || ctx.from?.first_name || 'Admin'}`,
        scheduledTime: scheduledTimestamp,
        creatorUsername: ctx.from?.username
      });

      this.pendingUploads.delete(uploadKey);
      await ctx.answerCallbackQuery({ text: '✅ پست با موفقیت زمان‌بندی شد!' });

      const targetTitle = targetId === 'all'
        ? 'تمام کانال‌ها'
        : (config.settings.channels.find(c => c.id === targetId)?.title || targetId);

      const successKb = new InlineKeyboard()
        .text('📋 مشاهده لیست پست‌های زمان‌بندی‌شده', 'cb:list_scheduled')
        .row()
        .text('🔙 بازگشت به منوی اصلی', 'cb:main_menu');

      try {
        await ctx.editMessageText(
          `✅ <b>پست با موفقیت در صف ارسال زمان‌بندی شد!</b>\n\n` +
          `📢 <b>کانال مقصد:</b> <b>${targetTitle}</b>\n` +
          `⏰ <b>زمان انتشار:</b> <code>${scheduledItem.scheduledTimeStr}</code>\n` +
          `🆔 <b>کد رهگیری:</b> <code>${scheduledItem.id}</code>\n\n` +
          `💡 ربات در موعد مقرر به صورت خودکار محتوا را منتشر کرده و در آمار ثبت خواهد کرد.`,
          {
            parse_mode: 'HTML',
            reply_markup: successKb
          }
        );
      } catch {}
    });

    // Custom Time Prompt
    this.bot.callbackQuery(/^cb:sched_custom:(.+):(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }

      const targetId = String(ctx.match[1] || '');
      const uploadKey = String(ctx.match[2] || '');

      if (!ctx.from) return;

      this.pendingSchedule.set(String(ctx.from.id), {
        targetId,
        uploadKey,
        timestamp: Date.now()
      });

      await ctx.answerCallbackQuery();

      const cancelKb = new InlineKeyboard().text('❌ انصراف', `cb:sched_menu:${targetId}:${uploadKey}`);

      try {
        await ctx.editMessageText(
          `✍️ <b>تنظیم دستی زمان ارسال</b>\n\n` +
          `لطفاً ساعت مورد نظر را ارسال کنید.\n\n` +
          `🔹 <b>نمونه‌های قابل قبول:</b>\n` +
          `▫️ فقط ساعت برای امروز (یا فردا اگر گذشته باشد): <code>21:30</code> یا <code>8:00</code>\n` +
          `▫️ تعداد دقیقه بعد: <code>45m</code> یا <code>45 دقیقه</code>\n` +
          `▫️ تاریخ و ساعت کامل میلادی: <code>2026-10-15 14:00</code>\n\n` +
          `ارسال متن <b>انصراف</b> برای لغو.`,
          {
            parse_mode: 'HTML',
            reply_markup: cancelKb
          }
        );
      } catch {}
    });

    // ================= Callbacks =================
    this.bot.callbackQuery('cb:main_menu', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const userName = ctx.from?.first_name || 'ادمین';
      try {
        await ctx.editMessageText(this.renderMainMenuHtml(userName), {
          parse_mode: 'HTML',
          reply_markup: this.getMainMenuKeyboard()
        });
      } catch {}
      await ctx.answerCallbackQuery();
    });

    this.bot.callbackQuery('cb:channels_menu', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      try {
        await ctx.editMessageText(this.renderChannelsMenuHtml(), {
          parse_mode: 'HTML',
          reply_markup: this.getChannelsMenuKeyboard()
        });
      } catch {}
      await ctx.answerCallbackQuery();
    });

    this.bot.callbackQuery('cb:settings_menu', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      try {
        await ctx.editMessageText(this.renderSettingsMenuHtml(), {
          parse_mode: 'HTML',
          reply_markup: this.getSettingsMenuKeyboard()
        });
      } catch {}
      await ctx.answerCallbackQuery();
    });

    // AI Provider Menu Callbacks
    this.bot.callbackQuery('cb:ai_menu', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      try {
        await ctx.editMessageText(this.renderAiSettingsHtml(), {
          parse_mode: 'HTML',
          reply_markup: this.getAiSettingsKeyboard()
        });
      } catch {}
      await ctx.answerCallbackQuery();
    });

    this.bot.callbackQuery(/^cb:set_ai:(auto|gemini|gemini_backup|gapgpt|gapgpt_gemma|gpt_6_luna)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }

      const selected = ctx.match[1] as 'auto' | 'gemini' | 'gemini_backup' | 'gapgpt' | 'gapgpt_gemma' | 'gpt_6_luna';
      config.updateSettings({ ai_provider: selected });

      const name = geminiService.getProviderDisplayName();
      await ctx.answerCallbackQuery({
        text: `✅ موتور فعال تغییر کرد به: ${name}`,
        show_alert: true
      });

      try {
        await ctx.editMessageText(this.renderAiSettingsHtml(), {
          parse_mode: 'HTML',
          reply_markup: this.getAiSettingsKeyboard()
        });
      } catch {}
    });

    this.bot.callbackQuery('cb:toggle_global', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const isPaused = config.toggleGlobalPause();
      const stateText = isPaused ? '🔴 سیستم متوقف شد (Pause)' : '🟢 سیستم فعال شد (Resume)';
      await ctx.answerCallbackQuery({ text: stateText, show_alert: true });

      try {
        await ctx.editMessageText(this.renderSettingsMenuHtml(), {
          parse_mode: 'HTML',
          reply_markup: this.getSettingsMenuKeyboard()
        });
      } catch {}
    });

    this.bot.callbackQuery('cb:toggle_approval', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const enabled = config.toggleApprovalMode();
      const txt = enabled ? '🟢 حالت تایید دستی فعال شد (پست‌ها پیش از ارسال به پیام‌رسان‌ها منتظر تایید می‌مانند)' : '🔴 حالت تایید دستی غیرفعال شد (ارسال آنی)';
      await ctx.answerCallbackQuery({ text: txt, show_alert: true });
      try {
        await ctx.editMessageText(this.renderSettingsMenuHtml(), {
          parse_mode: 'HTML',
          reply_markup: this.getSettingsMenuKeyboard()
        });
      } catch {}
    });

    this.bot.callbackQuery('cb:toggle_adfilter', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const enabled = config.toggleAdFilter();
      const txt = enabled ? '🟢 فیلتر تبلیغات و کلمات ناخواسته فعال شد' : '🔴 فیلتر تبلیغات غیرفعال شد';
      await ctx.answerCallbackQuery({ text: txt, show_alert: true });
      try {
        await ctx.editMessageText(this.renderSettingsMenuHtml(), {
          parse_mode: 'HTML',
          reply_markup: this.getSettingsMenuKeyboard()
        });
      } catch {}
    });

    // ================= Approval Mode Handlers =================
    this.bot.callbackQuery(/^cb:appr_ok:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const approvalId = String(ctx.match[1]);
      const pending = this.pendingApprovals.get(approvalId) || botDb.getPendingApproval(approvalId);

      if (!pending) {
        return ctx.answerCallbackQuery({
          text: '⚠️ این پست قبلاً تعیین تکلیف شده یا منقضی گردیده است.',
          show_alert: true
        });
      }

      const adminName = `@${ctx.from?.username || ctx.from?.first_name || 'Admin'}`;
      console.log(`[Telegram Approval] APPROVED by ${adminName} (${ctx.from?.id}) for approvalId=${approvalId} (channel=${pending.channelTitle}, postId=${pending.postId})`);

      const channel = pending.channel || config.settings.channels.find(c => c.id === pending.channelId);
      if (!channel) {
        return ctx.answerCallbackQuery({ text: 'کانال مقصد یافت نشد یا حذف شده است.', show_alert: true }).catch(() => {});
      }

      // Immediately acknowledge and release grammY polling loop so other buttons/updates never freeze
      await ctx.answerCallbackQuery({ text: '⏳ تایید شد. در حال ارسال به پیام‌رسان‌ها...' }).catch(() => {});
      this.pendingApprovals.delete(approvalId);
      botDb.updatePendingApprovalStatus(approvalId, 'approved');
      await this.syncAllPromptCopies(
        ctx,
        pending.deliveredMessages,
        `⏳ <b>تایید شده توسط ${adminName}</b>\n📢 <b>کانال:</b> ${channel.title}\n<i>در حال ارسال به پیام‌رسان‌ها...</i>`
      );

      void (async () => {
        try {
          if (!pending.isAlbum && pending.fileId && (!pending.filePath || !existsSync(pending.filePath))) {
            try {
              const dl = await this.downloadTelegramFileStream(pending.fileId);
              pending.filePath = dl.filePath;
              pending.fileName = dl.fileName;
            } catch (dlErr: any) {
              const errText = dlErr?.message || String(dlErr);
              const isTooBig = errText.includes('file is too big');
              if (isTooBig) {
                await this.syncAllPromptCopies(
                  ctx,
                  pending.deliveredMessages,
                  `❌ <b>ارسال پست ${pending.channelTitle} متوقف شد</b>\n\n` +
                  `فایل مدیا بالای ۲۰ مگابایت است و Bot API رسمی تلگرام اجازه دانلود آن را نمی‌دهد.\n` +
                  `💡 لطفاً این فایل را مستقیماً از پنل وب ارسال کنید.`
                );
              } else {
                this.pendingApprovals.set(approvalId, pending);
                botDb.savePendingApproval(pending);
                await this.syncAllPromptCopies(
                  ctx,
                  pending.deliveredMessages,
                  `⚠️ <b>خطای موقت شبکه در دریافت فایل از تلگرام</b>\n📢 <b>کانال:</b> ${pending.channelTitle}\n💬 <code>${escapeHtml(errText.slice(0, 140))}</code>`,
                  this.getApprovalKeyboard(approvalId)
                );
              }
              return;
            }
          }

          let bSuccess = false;
          let rSuccess = false;
          let eSuccess = false;

          if (pending.isAlbum && pending.albumItems) {
            const res = await dispatcher.broadcastAlbumForChannel({
              channel,
              items: pending.albumItems,
              caption: pending.caption || '',
              perPlatformCaptions: pending.perPlatformCaptions,
              source: pending.source,
              postId: pending.postId
            });
            bSuccess = Boolean(res.bale?.success);
            rSuccess = Boolean(res.rubika?.success);
            eSuccess = Boolean(res.eitaa?.success);
          } else {
            const res = await dispatcher.broadcastForChannel({
              channel,
              mediaType: pending.mediaType,
              filePath: pending.filePath,
              fileName: pending.fileName,
              rawText: pending.text,
              caption: pending.caption,
              perPlatformCaptions: pending.perPlatformCaptions,
              source: pending.source,
              postId: pending.postId
            });
            bSuccess = Boolean(res.bale?.success);
            rSuccess = Boolean(res.rubika?.success);
            eSuccess = Boolean(res.eitaa?.success);
          }

          const bIcon = bSuccess ? '✅ بله' : '❌ بله';
          const rIcon = rSuccess ? '✅ روبیکا' : '❌ روبیکا';
          const eIcon = eSuccess ? '✅ ایتا' : '⚪ ایتا';

          const confirmationMsg = (
            `✅ <b>پست با موفقیت تایید و به مقاصد ارسال شد!</b>\n\n` +
            `📢 <b>کانال:</b> ${channel.title}\n` +
            `👤 <b>تاییدکننده:</b> ${adminName}\n` +
            `📊 <b>نتیجه ارسال:</b> ${bIcon} | ${rIcon} | ${eIcon}`
          );

          await this.syncAllPromptCopies(ctx, pending.deliveredMessages, confirmationMsg);
          if (ctx.chat?.id && String(ctx.chat.id) === String(config.settings.report_group_id)) {
            const msgId = ctx.callbackQuery?.message?.message_id;
            if (msgId) {
              this.scheduleAutoDeleteMessage(ctx.chat.id, msgId, 10 * 60 * 1000);
            }
          }
        } catch (err: any) {
          console.error('[Telegram] Error dispatching approved post:', err);
          await this.syncAllPromptCopies(ctx, pending.deliveredMessages, `❌ خطا در بازنشر پست تایید شده:\n${err.message || String(err)}`);
        }
      })();
    });

    this.bot.callbackQuery(/^cb:appr_no:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const approvalId = String(ctx.match[1]);
      const pending = this.pendingApprovals.get(approvalId) || botDb.getPendingApproval(approvalId);
      this.pendingApprovals.delete(approvalId);
      botDb.updatePendingApprovalStatus(approvalId, 'rejected');

      if (pending?.filePath && existsSync(pending.filePath)) {
        try { unlinkSync(pending.filePath); } catch {}
      }

      const adminName = `@${ctx.from?.username || ctx.from?.first_name || 'Admin'}`;
      console.log(`[Telegram Approval] CANCELLED by ${adminName} (${ctx.from?.id}) for approvalId=${approvalId} (channel=${pending?.channelTitle || 'unknown'}, postId=${pending?.postId || 'unknown'})`);

      await ctx.answerCallbackQuery({ text: '❌ ارسال این پست لغو گردید.' });

      const title = pending?.channel?.title || 'کانال';
      await this.syncAllPromptCopies(
        ctx,
        pending?.deliveredMessages,
        `❌ <b>ارسال پست ${title} توسط ${adminName} لغو شد.</b>\n` +
        `این پست به هیچ‌کدام از پیام‌رسان‌ها فوروارد نخواهد شد.`
      );
    });

    this.bot.callbackQuery(/^cb:appr_edit:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const approvalId = String(ctx.match[1]);
      const pending = this.pendingApprovals.get(approvalId) || botDb.getPendingApproval(approvalId);
      if (!pending) return ctx.answerCallbackQuery({ text: 'پست یافت نشد.' });

      await ctx.answerCallbackQuery();
      const editKb = new InlineKeyboard()
        .text('📝 ویرایش کلی (همه پیام‌رسان‌ها)', `cb:appr_set_edit:${approvalId}:all`)
        .row()
        .text('🍃 فقط بله', `cb:appr_set_edit:${approvalId}:bale`)
        .text('🟣 فقط روبیکا', `cb:appr_set_edit:${approvalId}:rubika`)
        .text('🟠 فقط ایتا', `cb:appr_set_edit:${approvalId}:eitaa`)
        .row()
        .text('🔙 بازگشت', `cb:appr_back:${approvalId}`);

      await this.editPromptMessage(
        ctx,
        `✏️ <b>انتخاب پلتفرم برای ویرایش متن:</b>\n\n` +
        `می‌توانید متن را به طور سراسری یا به صورت تفکیک‌شده برای هر شبکه اجتماعی شخصی‌سازی کنید:`,
        editKb
      );
    });

    this.bot.callbackQuery(/^cb:appr_set_edit:(.+):(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const approvalId = String(ctx.match[1]);
      const platform = String(ctx.match[2]) as 'all' | 'bale' | 'rubika' | 'eitaa';
      if (ctx.from) {
        this.adminEditSessions.set(ctx.from.id, { approvalId, platform });
      }
      await ctx.answerCallbackQuery({ text: 'آماده دریافت متن جدید...' });

      const platName = platform === 'all' ? 'همه پیام‌رسان‌ها' : (platform === 'bale' ? 'بله' : (platform === 'rubika' ? 'روبیکا' : 'ایتا'));
      await ctx.reply(
        `✍️ <b>لطفاً متن یا کپشن جدید خود برای (${platName}) را تایپ و ارسال کنید:</b>\n\n` +
        `<i>(برای انصراف /cancel بفرستید)</i>`,
        { parse_mode: 'HTML' }
      );
    });

    this.bot.callbackQuery(/^cb:appr_ai:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const approvalId = String(ctx.match[1]);
      const pending = this.pendingApprovals.get(approvalId) || botDb.getPendingApproval(approvalId);
      if (!pending) return ctx.answerCallbackQuery({ text: 'پست یافت نشد.' });

      const baseText = pending.caption || pending.text || '';
      if (!baseText.trim()) {
        return ctx.answerCallbackQuery({ text: 'این پست فاقد متن یا کپشن برای بهینه‌سازی است!', show_alert: true });
      }

      await ctx.answerCallbackQuery({ text: '✨ در حال بهینه‌سازی با هوش مصنوعی...' });

      try {
        const prompt = (
          `به عنوان یک کارشناس ارشد تولید محتوای شبکه‌های اجتماعی فارسی (بله، روبیکا، ایتا)، متن زیر را بازنویسی و بهینه‌سازی کن:\n` +
          `- لحن جذاب، گیرا و حرفه‌ای\n` +
          `- پاراگراف‌بندی تمیز با اموجی‌های مناسب\n` +
          `- هشتگ‌های کاربردی مرتبط\n` +
          `- حذف لینک‌های تبلیغاتی مزاحم و نامربوط\n\n` +
          `متن اصلی:\n${baseText}\n\n` +
          `فقط متن نهایی و اصلاح‌شده را بدون هیچ مقدمه یا توضیح اضافه تحویل بده:`
        );

        const enhanced = await geminiService.generateResponse(prompt);
        if (!enhanced || enhanced.length < 5) {
          throw new Error('پاسخ معتبری از هوش مصنوعی دریافت نشد');
        }

        pending.aiEnhancedText = enhanced.trim();
        this.pendingApprovals.set(approvalId, pending);
        botDb.savePendingApproval(pending);

        const aiKb = new InlineKeyboard()
          .text('✅ اعمال و جایگزینی این متن', `cb:appr_apply_ai:${approvalId}`)
          .row()
          .text('🔙 بازگشت بدون تغییر', `cb:appr_back:${approvalId}`);

        await this.editPromptMessage(
          ctx,
          `✨ <b>پیشنهاد بهینه‌سازی شده توسط هوش مصنوعی:</b>\n\n` +
          `<i>${enhanced.slice(0, 600)}</i>\n\n` +
          `👇 آیا مایلید این متن جایگزین متن قبلی شود؟`,
          aiKb
        );
      } catch (err: any) {
        console.error('[Telegram] AI optimization error:', err);
        await ctx.reply(`⚠️ خطا در بهینه‌سازی متن با هوش مصنوعی:\n${err.message || String(err)}`);
      }
    });

    this.bot.callbackQuery(/^cb:appr_apply_ai:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const approvalId = String(ctx.match[1]);
      const pending = this.pendingApprovals.get(approvalId) || botDb.getPendingApproval(approvalId);
      if (!pending || !pending.aiEnhancedText) return ctx.answerCallbackQuery({ text: 'متن هوش مصنوعی یافت نشد.' });

      pending.caption = pending.aiEnhancedText;
      if (pending.text) pending.text = pending.aiEnhancedText;
      if (pending.perPlatformCaptions) {
        pending.perPlatformCaptions.bale = pending.aiEnhancedText;
        pending.perPlatformCaptions.rubika = pending.aiEnhancedText;
        pending.perPlatformCaptions.eitaa = pending.aiEnhancedText;
      }
      this.pendingApprovals.set(approvalId, pending);
      botDb.savePendingApproval(pending);

      await ctx.answerCallbackQuery({ text: '✅ متن بهینه‌شده اعمال گردید!' });

      const contentPreview = pending.caption.slice(0, 300);
      await this.editPromptMessage(
        ctx,
        `✨ <b>متن با پیشنهاد هوش مصنوعی با موفقیت به‌روز شد!</b>\n\n` +
        `📢 <b>کانال:</b> ${pending.channelTitle}\n` +
        `📝 <b>پیش‌نمایش جدید:</b>\n<i>${contentPreview}</i>\n\n` +
        `👇 جهت اقدام نهایی انتخاب کنید:`,
        this.getApprovalKeyboard(approvalId)
      );
    });

    this.bot.callbackQuery(/^cb:appr_links:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const approvalId = String(ctx.match[1]);
      const pending = this.pendingApprovals.get(approvalId) || botDb.getPendingApproval(approvalId);
      if (!pending) return ctx.answerCallbackQuery({ text: 'پست یافت نشد.' });

      const channel = pending.channel || config.settings.channels.find(c => c.id === pending.channelId);
      if (!channel) return ctx.answerCallbackQuery({ text: 'کانال یافت نشد.' });

      const baseText = pending.caption || pending.text || '';
      const transformed = this.transformLinksForPlatforms(baseText, channel);
      pending.perPlatformCaptions = transformed;
      this.pendingApprovals.set(approvalId, pending);
      botDb.savePendingApproval(pending);

      await ctx.answerCallbackQuery({
        text: '🔗 لینک‌ها برای بله (ble.ir)، روبیکا (rubika.ir) و ایتا (eitaa.com) متناسب‌سازی شدند!',
        show_alert: true
      });

      await this.editPromptMessage(
        ctx,
        `🔗 <b>لینک‌های پست با موفقیت تفکیک و متناسب‌سازی شدند!</b>\n\n` +
        `📢 <b>کانال:</b> ${pending.channelTitle}\n` +
        `▫️ بله: لینک‌های <code>ble.ir</code>\n` +
        `▫️ روبیکا: لینک‌های <code>rubika.ir</code>\n` +
        `▫️ ایتا: لینک‌های <code>eitaa.com</code>\n\n` +
        `👇 جهت بررسی یا ارسال اقدام فرمایید:`,
        this.getApprovalKeyboard(approvalId)
      );
    });

    this.bot.callbackQuery(/^cb:appr_preview:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const approvalId = String(ctx.match[1]);
      const pending = this.pendingApprovals.get(approvalId) || botDb.getPendingApproval(approvalId);
      if (!pending) return ctx.answerCallbackQuery({ text: 'پست یافت نشد.' });

      await ctx.answerCallbackQuery();
      const bText = pending.perPlatformCaptions?.bale || pending.caption || pending.text || '(بدون متن)';
      const rText = pending.perPlatformCaptions?.rubika || pending.caption || pending.text || '(بدون متن)';
      const eText = pending.perPlatformCaptions?.eitaa || pending.caption || pending.text || '(بدون متن)';

      const kb = new InlineKeyboard().text('🔙 بازگشت به پست', `cb:appr_back:${approvalId}`);

      await this.editPromptMessage(
        ctx,
        `👁️ <b>پیش‌نمایش کپشن در پیام‌رسان‌های مختلف:</b>\n\n` +
        `🍃 <b>بله:</b>\n<i>${bText.slice(0, 180)}</i>\n\n` +
        `🟣 <b>روبیکا:</b>\n<i>${rText.slice(0, 180)}</i>\n\n` +
        `🟠 <b>ایتا:</b>\n<i>${eText.slice(0, 180)}</i>`,
        kb
      );
    });

    this.bot.callbackQuery(/^cb:appr_send:(.+):(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const platform = String(ctx.match[1]) as 'bale' | 'rubika' | 'eitaa';
      const approvalId = String(ctx.match[2]);
      const pending = this.pendingApprovals.get(approvalId) || botDb.getPendingApproval(approvalId);
      if (!pending) return ctx.answerCallbackQuery({ text: 'پست یافت نشد.' });

      const adminName = `@${ctx.from?.username || ctx.from?.first_name || 'Admin'}`;
      console.log(`[Telegram Approval] SINGLE-PLATFORM (${platform}) by ${adminName} (${ctx.from?.id}) for approvalId=${approvalId} (channel=${pending.channelTitle}, postId=${pending.postId})`);

      const platFa = platform === 'bale' ? 'بله' : (platform === 'rubika' ? 'روبیکا' : 'ایتا');
      if (!pending.isAlbum && pending.fileId && (!pending.filePath || !existsSync(pending.filePath))) {
        await ctx.answerCallbackQuery({ text: '⏳ در حال دریافت فایل از تلگرام...' }).catch(() => {});
        try {
          const dl = await this.downloadTelegramFileStream(pending.fileId);
          pending.filePath = dl.filePath;
          pending.fileName = dl.fileName;
        } catch (dlErr: any) {
          const errText = dlErr?.message || String(dlErr);
          const msg = errText.includes('file is too big')
            ? '❌ فایل بالای ۲۰ مگابایت است و از تلگرام قابل دانلود نیست. از پنل وب ارسال کنید.'
            : '⚠️ خطای موقت شبکه در دریافت فایل از تلگرام؛ دوباره تلاش کنید.';
          return ctx.answerCallbackQuery({ text: msg, show_alert: true }).catch(() => {});
        }
      }
      await ctx.answerCallbackQuery({ text: `⏳ در حال ارسال فقط به ${platFa}...` }).catch(() => {});

      try {
        const channel = pending.channel || config.settings.channels.find(c => c.id === pending.channelId);
        if (!channel) return ctx.answerCallbackQuery({ text: 'کانال یافت نشد.' });

        const targetCaption = pending.perPlatformCaptions?.[platform] || pending.caption;
        let res: Record<string, PlatformResult> = {};
        if (pending.isAlbum && pending.albumItems) {
          res = await dispatcher.broadcastAlbumForChannel({
            channel,
            items: pending.albumItems,
            caption: targetCaption || '',
            perPlatformCaptions: pending.perPlatformCaptions,
            source: pending.source,
            postId: pending.postId,
            onlyPlatform: platform
          });
        } else {
          res = await dispatcher.broadcastForChannel({
            channel,
            mediaType: pending.mediaType,
            filePath: pending.filePath,
            fileName: pending.fileName,
            rawText: pending.text,
            caption: targetCaption,
            perPlatformCaptions: pending.perPlatformCaptions,
            source: pending.source,
            postId: pending.postId,
            onlyPlatform: platform
          });
        }

        const platRes = res[platform];
        if (platRes?.success) {
          await ctx.reply(`✅ پست با موفقیت به صورت اختصاصی به <b>${platFa}</b> ارسال شد!`, { parse_mode: 'HTML' });
        } else {
          await ctx.reply(`❌ خطا در ارسال اختصاصی به ${platFa}:\n${platRes?.error || 'ارسال ناموفق بود'}`, { parse_mode: 'HTML' });
        }
      } catch (err: any) {
        try {
          await ctx.reply(`❌ خطا در ارسال به ${platFa}: ${err.message || String(err)}`);
        } catch {}
      }
    });

    // ================= Sub-Brand Multi-Select Forward Handlers =================
    const getSubBrandEntry = (sbId: string): SubBrandPending | undefined => {
      let entry = this.pendingSubBrands.get(sbId);
      if (!entry) {
        const saved = botDb.getSubBrandPending(sbId);
        if (saved) {
          entry = {
            ...saved,
            selected: new Set<string>(Array.isArray(saved.selected) ? saved.selected : [])
          };
          this.pendingSubBrands.set(sbId, entry);
        }
      }
      return entry;
    };

    const persistSubBrandEntry = (entry: SubBrandPending) => {
      botDb.saveSubBrandPending(entry.id, {
        ...entry,
        selected: Array.from(entry.selected)
      }, entry.createdAt);
    };

    this.bot.callbackQuery(/^cb:sb_tog:([^:]+):([^:]+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' }).catch(() => {});
      }
      const sbId = String(ctx.match[1]);
      const key = String(ctx.match[2]);
      const entry = getSubBrandEntry(sbId);
      if (!entry || entry.resolved) {
        return ctx.answerCallbackQuery({ text: '⚠️ این مورد قبلاً تعیین تکلیف شده یا منقضی شده است.', show_alert: true }).catch(() => {});
      }

      if (entry.selected.has(key)) entry.selected.delete(key);
      else entry.selected.add(key);
      persistSubBrandEntry(entry);

      await ctx.answerCallbackQuery().catch(() => {});
      try {
        await ctx.editMessageReplyMarkup({ reply_markup: this.buildSubBrandKeyboard(entry) });
      } catch {}
    });

    this.bot.callbackQuery(/^cb:sb_go:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' }).catch(() => {});
      }
      const sbId = String(ctx.match[1]);
      const entry = getSubBrandEntry(sbId);
      if (!entry || entry.resolved) {
        return ctx.answerCallbackQuery({ text: '⚠️ این مورد قبلاً تعیین تکلیف شده یا منقضی شده است.', show_alert: true }).catch(() => {});
      }
      if (entry.selected.size === 0) {
        return ctx.answerCallbackQuery({
          text: 'لطفاً حداقل یک کانال انتخاب کنید یا دکمه «همه» / «هیچی» را بزنید.',
          show_alert: true
        }).catch(() => {});
      }

      entry.resolved = true;
      this.pendingSubBrands.delete(sbId);
      botDb.deleteSubBrandPending(sbId);
      const targets = SUB_BRAND_CHANNELS.filter(c => entry.selected.has(c.key));
      const adminName = `@${ctx.from?.username || ctx.from?.first_name || 'Admin'}`;
      console.log(`[SubBrand] SEND SELECTED (${targets.map(t => t.key).join(',')}) by ${adminName} for ${sbId}`);
      await ctx.answerCallbackQuery({ text: `⏳ در حال ارسال به ${targets.length} کانال...` }).catch(() => {});
      await this.syncAllPromptCopies(
        ctx,
        entry.deliveredMessages,
        `⏳ <b>در حال ارسال به ${targets.length} کانال زیربرند توسط ${adminName}...</b>`
      );

      void (async () => {
        try {
          const summary = await this.dispatchToSubBrandChannels(entry, targets);
          await this.syncAllPromptCopies(
            ctx,
            entry.deliveredMessages,
            `✅ <b>بازنشر زیربرند توسط ${adminName} انجام شد:</b>\n\n${summary}`
          );
        } catch (err: any) {
          console.error('[SubBrand] Error in cb:sb_go:', err);
        }
      })();
    });

    this.bot.callbackQuery(/^cb:sb_all:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' }).catch(() => {});
      }
      const sbId = String(ctx.match[1]);
      const entry = getSubBrandEntry(sbId);
      if (!entry || entry.resolved) {
        return ctx.answerCallbackQuery({ text: '⚠️ این مورد قبلاً تعیین تکلیف شده یا منقضی شده است.', show_alert: true }).catch(() => {});
      }

      entry.resolved = true;
      this.pendingSubBrands.delete(sbId);
      botDb.deleteSubBrandPending(sbId);
      const adminName = `@${ctx.from?.username || ctx.from?.first_name || 'Admin'}`;
      console.log(`[SubBrand] SEND ALL by ${adminName} for ${sbId}`);
      await ctx.answerCallbackQuery({ text: '⏳ در حال ارسال به همه ۶ کانال...' }).catch(() => {});
      await this.syncAllPromptCopies(
        ctx,
        entry.deliveredMessages,
        `⏳ <b>در حال ارسال به همه ۶ کانال زیربرند توسط ${adminName}...</b>`
      );

      void (async () => {
        try {
          const summary = await this.dispatchToSubBrandChannels(entry, [...SUB_BRAND_CHANNELS]);
          await this.syncAllPromptCopies(
            ctx,
            entry.deliveredMessages,
            `✅ <b>بازنشر در همه ۶ کانال زیربرند توسط ${adminName} انجام شد:</b>\n\n${summary}`
          );
        } catch (err: any) {
          console.error('[SubBrand] Error in cb:sb_all:', err);
        }
      })();
    });

    this.bot.callbackQuery(/^cb:sb_none:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' }).catch(() => {});
      }
      const sbId = String(ctx.match[1]);
      const entry = getSubBrandEntry(sbId);
      if (!entry || entry.resolved) {
        return ctx.answerCallbackQuery({ text: '⚠️ این مورد قبلاً تعیین تکلیف شده است.' }).catch(() => {});
      }

      entry.resolved = true;
      this.pendingSubBrands.delete(sbId);
      botDb.deleteSubBrandPending(sbId);
      const adminName = `@${ctx.from?.username || ctx.from?.first_name || 'Admin'}`;
      console.log(`[SubBrand] CANCELLED (NONE) by ${adminName} for ${sbId}`);
      await ctx.answerCallbackQuery({ text: '❌ لغو شد (هیچی).' }).catch(() => {});
      await this.syncAllPromptCopies(
        ctx,
        entry.deliveredMessages,
        `❌ <b>بازنشر در کانال‌های زیربرند توسط ${adminName} لغو شد (هیچی).</b>`
      );
    });

    // ================= Manual Retry Button Handler =================
    this.bot.callbackQuery(/^cb:retry_job:(\d+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const jobId = Number(ctx.match[1]);
      const job = botDb.getRetryJobById(jobId);
      if (!job) {
        return ctx.answerCallbackQuery({ text: '⚠️ این مورد در صف یافت نشد یا منقضی شده است.', show_alert: true });
      }
      if (job.status === 'completed') {
        await ctx.answerCallbackQuery({ text: '✅ این پست قبلاً با موفقیت ارسال شده است.' });
        try {
          await ctx.editMessageText('✅ <b>این پست قبلاً با موفقیت ارسال شده است.</b>', { parse_mode: 'HTML' });
        } catch {}
        return;
      }

      const platFa = job.platform === 'bale' ? '🍃 بله' : (job.platform === 'rubika' ? '🟣 روبیکا' : '🟠 ایتا');
      await ctx.answerCallbackQuery({ text: `⏳ در حال تلاش مجدد برای ${platFa}...` });

      const ok = await retryQueue.retryManually(jobId);
      const adminName = `@${ctx.from?.username || ctx.from?.first_name || 'Admin'}`;
      if (ok) {
        try {
          await ctx.editMessageText(
            `✅ <b>ارسال مجدد به ${platFa} با موفقیت انجام شد!</b>\n👤 توسط ${adminName}`,
            { parse_mode: 'HTML' }
          );
        } catch {}
      } else {
        const updated = botDb.getRetryJobById(jobId);
        const errText = updated?.last_error || 'ارسال ناموفق بود';
        const timeNow = new Intl.DateTimeFormat('fa-IR', {
          timeZone: 'Asia/Tehran',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit'
        }).format(new Date());
        try {
          await ctx.editMessageText(
            `⚠️ <b>تلاش مجدد به ${platFa} ناموفق بود</b>\n💬 <code>${escapeHtml(errText.slice(0, 180))}</code>\n🕒 آخرین تلاش: ${timeNow}`,
            {
              parse_mode: 'HTML',
              reply_markup: new InlineKeyboard().text('🔄 تلاش مجدد', `cb:retry_job:${jobId}`)
            }
          );
        } catch {}
      }
    });

    this.bot.callbackQuery(/^cb:appr_back:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const approvalId = String(ctx.match[1]);
      const pending = this.pendingApprovals.get(approvalId) || botDb.getPendingApproval(approvalId);
      if (!pending) return ctx.answerCallbackQuery({ text: 'پست یافت نشد.' });

      await ctx.answerCallbackQuery();
      const contentPreview = (pending.caption || pending.text || '(بدون کپشن/متن)').slice(0, 300);
      await this.editPromptMessage(
        ctx,
        `📋 <b>پست در انتظار تایید برای بازنشر:</b>\n\n` +
        `📢 <b>کانال:</b> ${pending.channelTitle}\n` +
        `📝 <b>پیش‌نمایش محتوا:</b>\n<i>${contentPreview}</i>\n\n` +
        `👇 لطفاً از گزینه‌های زیر اقدام نمایید:`,
        this.getApprovalKeyboard(approvalId)
      );
    });

    this.bot.callbackQuery('cb:test_conns', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      await ctx.answerCallbackQuery({ text: '⏳ در حال بررسی اتصال پیام‌رسان‌ها...' });

      const res = await dispatcher.testAllConnections();
      const baleText = res?.bale?.success ? '🟢 متصل' : `🔴 خطا (${res?.bale?.error || 'قطع'})`;
      const rubikaText = res?.rubika?.success ? '🟢 متصل' : `🔴 خطا (${res?.rubika?.error || 'قطع'})`;
      const eitaaText = res?.eitaa?.success ? '🟢 متصل' : '⚪ تنظیم‌نشده';

      const msg = (
        `📊 <b>نتیجه بررسی وضعیت اتصال پیام‌رسان‌ها:</b>\n\n` +
        `🔹 <b>بله (Bale):</b> ${baleText}\n` +
        `🔹 <b>روبیکا (Rubika):</b> ${rubikaText}\n` +
        `🔹 <b>ایتا (Eitaa):</b> ${eitaaText}\n`
      );

      const kb = new InlineKeyboard().text('🔙 بازگشت به منوی اصلی', 'cb:main_menu');
      try {
        await ctx.editMessageText(msg, { parse_mode: 'HTML', reply_markup: kb });
      } catch {}
    });

    this.bot.callbackQuery('cb:add_channel_wizard', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      if (ctx.from) {
        this.pendingChannelWizard.set(ctx.from.id, {
          step: 'title',
          data: {},
          timestamp: Date.now()
        });
      }
      await ctx.answerCallbackQuery();
      const cancelKb = new InlineKeyboard().text('❌ انصراف', 'cb:cancel_wizard');
      await ctx.reply(
        `➕ <b>افزودن کانال جدید برای بازنشر (مرحله ۱ از ۴)</b>\n\n` +
        `لطفاً <b>نام یا عنوان کانال</b> را ارسال کنید (مثال: <code>سیکاپ سلامت</code>):\n\n` +
        `<i>(برای انصراف دکمه زیر را بزنید یا کلمه انصراف را ارسال کنید)</i>`,
        { parse_mode: 'HTML', reply_markup: cancelKb }
      );
    });

    this.bot.callbackQuery('cb:cancel_wizard', async (ctx) => {
      if (ctx.from) {
        this.pendingChannelWizard.delete(ctx.from.id);
      }
      await ctx.answerCallbackQuery({ text: 'عملیات لغو شد.' });
      try {
        await ctx.editMessageText('❌ افزودن کانال جدید لغو شد.');
      } catch {}
    });

    this.bot.callbackQuery(/^cb:ch:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const chId = ctx.match[1];
      const matched = config.settings.channels.find(c => c.id === chId);
      if (!matched) return ctx.answerCallbackQuery({ text: 'کانال یافت نشد' });

      const statusIcon = matched.is_active ? '🟢 فعال' : '🔴 غیرفعال';
      const platDetails: string[] = [];
      if (matched.telegram_id) platDetails.push(`✈️ <b>مبدأ تلگرام:</b> <code>${matched.telegram_id}</code>`);
      if (matched.bale_id) platDetails.push(`🍃 <b>مقصد بله:</b> <code>${matched.bale_id}</code>`);
      if (matched.rubika_id) platDetails.push(`🟣 <b>مقصد روبیکا:</b> <code>${matched.rubika_id}</code>`);
      if (matched.eitaa_id) platDetails.push(`🟠 <b>مقصد ایتا:</b> <code>${matched.eitaa_id}</code>`);
      platDetails.push(`🔑 <b>توکن ایتا:</b> ${matched.eitaa_token ? `<code>${matched.eitaa_token.slice(0, 12)}...</code> (اختصاصی)` : 'پیش‌فرض سراسری'}`);

      const msg = (
        `📋 <b>اطلاعات و تنظیمات کانال: ${matched.title}</b>\n\n` +
        `🔹 <b>وضعیت بازنشر:</b> ${statusIcon}\n\n` +
        platDetails.join('\n') + `\n\n` +
        `👇 جهت تغییر وضعیت یا ارسال تست کلیک کنید:`
      );

      try {
        await ctx.editMessageText(msg, {
          parse_mode: 'HTML',
          reply_markup: this.getChannelKeyboard(matched)
        });
      } catch {}
      await ctx.answerCallbackQuery();
    });

    this.bot.callbackQuery(/^cb:set_eitaa:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const chId = String(ctx.match[1]);
      const matched = config.settings.channels.find(c => c.id === chId);
      if (!matched) return ctx.answerCallbackQuery({ text: 'کانال یافت نشد' });

      if (ctx.from) {
        this.pendingChannelWizard.set(ctx.from.id, {
          step: 'edit_eitaa_token',
          channelId: chId,
          data: {},
          timestamp: Date.now()
        });
      }

      await ctx.answerCallbackQuery();
      const cancelKb = new InlineKeyboard().text('❌ انصراف', 'cb:cancel_wizard');
      await ctx.reply(
        `🔑 <b>تنظیم توکن و آیدی ایتا برای «${matched.title}»</b>\n\n` +
        `🟠 <b>آیدی فعلی ایتا:</b> <code>${matched.eitaa_id || '(تنظیم نشده)'}</code>\n` +
        `🔑 <b>توکن فعلی:</b> ${matched.eitaa_token ? `<code>${matched.eitaa_token.slice(0, 12)}...</code>` : 'پیش‌فرض سراسری'}\n\n` +
        `لطفاً <b>توکن اختصاصی ربات ایتا</b> را ارسال کنید:\n` +
        `• برای حذف توکن اختصاصی (استفاده از سراسری): <code>-</code>\n` +
        `• برای رد شدن و رفتن به تنظیم آیدی: <code>بعدی</code>`,
        { parse_mode: 'HTML', reply_markup: cancelKb }
      );
    });

    this.bot.callbackQuery(/^cb:toggle_ch:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const chId = String(ctx.match[1]);
      const newState = config.toggleChannelPause(chId);
      const stateStr = newState ? '🟢 فعال' : '🔴 غیرفعال';
      await ctx.answerCallbackQuery({ text: `وضعیت کانال به ${stateStr} تغییر یافت.`, show_alert: true });

      const matched = config.settings.channels.find(c => c.id === chId);
      if (matched) {
        const statusIcon = matched.is_active ? '🟢 فعال' : '🔴 غیرفعال';
        const platDetails: string[] = [];
        if (matched.telegram_id) platDetails.push(`✈️ <b>مبدأ تلگرام:</b> <code>${matched.telegram_id}</code>`);
        if (matched.bale_id) platDetails.push(`🍃 <b>مقصد بله:</b> <code>${matched.bale_id}</code>`);
        if (matched.rubika_id) platDetails.push(`🟣 <b>مقصد روبیکا:</b> <code>${matched.rubika_id}</code>`);
        if (matched.eitaa_id) platDetails.push(`🟠 <b>مقصد ایتا:</b> <code>${matched.eitaa_id}</code>`);
      platDetails.push(`🔑 <b>توکن ایتا:</b> ${matched.eitaa_token ? `<code>${matched.eitaa_token.slice(0, 12)}...</code> (اختصاصی)` : 'پیش‌فرض سراسری'}`);

        const msg = (
          `📋 <b>اطلاعات و تنظیمات کانال: ${matched.title}</b>\n\n` +
          `🔹 <b>وضعیت بازنشر:</b> ${statusIcon}\n\n` +
          platDetails.join('\n') + `\n\n` +
          `👇 جهت تغییر وضعیت یا ارسال تست کلیک کنید:`
        );
        try {
          await ctx.editMessageText(msg, {
            parse_mode: 'HTML',
            reply_markup: this.getChannelKeyboard(matched)
          });
        } catch {}
      }
    });

    this.bot.callbackQuery(/^cb:del_ch_ask:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const chId = String(ctx.match[1]);
      const matched = config.settings.channels.find(c => c.id === chId);
      if (!matched) return ctx.answerCallbackQuery({ text: 'کانال یافت نشد' });

      await ctx.answerCallbackQuery();
      const confirmKb = new InlineKeyboard()
        .text('🗑️ بله، کانال حذف شود', `cb:del_ch_confirm:${chId}`)
        .row()
        .text('❌ انصراف و بازگشت', `cb:ch:${chId}`);

      try {
        await ctx.editMessageText(
          `⚠️ <b>هشدار حذف کانال!</b>\n\n` +
          `آیا مطمئن هستید که می‌خواهید کانال <b>${matched.title}</b> (<code>${matched.telegram_id}</code>) را از لیست حذف کنید؟\n\n` +
          `<i>با حذف این کانال، بازنشر پست‌های آن به پیام‌رسان‌ها متوقف خواهد شد.</i>`,
          { parse_mode: 'HTML', reply_markup: confirmKb }
        );
      } catch {}
    });

    this.bot.callbackQuery(/^cb:del_ch_confirm:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const chId = String(ctx.match[1]);
      const removed = config.removeChannel(chId);

      if (removed) {
        await ctx.answerCallbackQuery({ text: 'کانال با موفقیت حذف شد.', show_alert: true });
        const userName = ctx.from?.first_name || 'ادمین';
        try {
          await ctx.editMessageText(this.renderMainMenuHtml(userName), {
            parse_mode: 'HTML',
            reply_markup: this.getMainMenuKeyboard()
          });
        } catch {}
      } else {
        await ctx.answerCallbackQuery({ text: 'خطا در حذف یا کانال وجود ندارد.', show_alert: true });
      }
    });

    this.bot.callbackQuery(/^cb:test_post:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const chId = ctx.match[1];
      const matched = config.settings.channels.find(c => c.id === chId);
      if (!matched) return ctx.answerCallbackQuery({ text: 'کانال یافت نشد' });

      await ctx.answerCallbackQuery({ text: `⏳ در حال ارسال پست تست به ${matched.title}...` });

      const testText = `این یک پیام آزمایشی برای کانال ${matched.title} از ربات بازنشر است.`;
      const res = await dispatcher.broadcastForChannel({
        channel: matched,
        mediaType: 'text',
        rawText: testText,
        source: `Admin Test (@${ctx.from?.username})`
      });

      const bIcon = res.bale?.success ? '✅' : '❌';
      const rIcon = res.rubika?.success ? '✅' : '❌';
      const eIcon = res.eitaa?.success ? '✅' : '⚪';

      await ctx.reply(
        `📢 نتیجه ارسال تست به <b>${matched.title}</b>:\n\n` +
        `▫️ بله: ${bIcon}\n` +
        `▫️ روبیکا: ${rIcon}\n` +
        `▫️ ایتا: ${eIcon}`,
        { parse_mode: 'HTML' }
      );
    });

    this.bot.callbackQuery('cb:logs', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }

      const history = dispatcher.getRecentHistory(5);
      let text = '📜 <b>آخرین پیام‌های بازنشر شده:</b>\n\n';

      if (history.length === 0) {
        text += 'هنوز پیامی بازنشر نشده است.\n';
      } else {
        for (const item of history) {
          const b = item.results.bale?.success ? '✅' : '❌';
          const r = item.results.rubika?.success ? '✅' : '❌';
          text += `⏰ ${item.timestamp}\n📢 <b>${item.channel_name}</b>\n💬 ${item.content_preview}\nنتیجه: بله: ${b} | روبیکا: ${r}\n────────────────\n`;
        }
      }

      const kb = new InlineKeyboard().text('🔙 بازگشت به منوی اصلی', 'cb:main_menu');
      try {
        await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: kb });
      } catch {}
      await ctx.answerCallbackQuery();
    });

    this.bot.callbackQuery('cb:daily_report', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      try {
        await ctx.editMessageText(this.renderDailyReportHtml(), {
          parse_mode: 'HTML',
          reply_markup: this.getDailyReportKeyboard()
        });
      } catch {}
      await ctx.answerCallbackQuery();
    });

    this.bot.callbackQuery('cb:send_report_now', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      await ctx.answerCallbackQuery({ text: '⏳ در حال ارسال گزارش به گروه...' });
      const res = await dailyReportScheduler.sendDailyReport();
      if (res.success) {
        await ctx.reply(`✅ گزارش روزانه با موفقیت به گروه <b>${config.settings.report_group_title || 'سیکاپ سوشال'}</b> ارسال شد.`, { parse_mode: 'HTML' });
      } else {
        await ctx.reply(`❌ خطا در ارسال گزارش:\n${res.error}`, { parse_mode: 'HTML' });
      }
    });

    this.bot.callbackQuery('cb:preview_report', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const preview = await statsService.generateReportHtml();
      const kb = new InlineKeyboard().text('🔙 بازگشت به تنظیمات گزارش', 'cb:daily_report');
      try {
        await ctx.editMessageText(preview, {
          parse_mode: 'HTML',
          reply_markup: kb
        });
      } catch {}
      await ctx.answerCallbackQuery();
    });

    this.bot.callbackQuery('cb:toggle_daily_report', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const current = config.settings.daily_report_enabled;
      config.updateSettings({ daily_report_enabled: !current });
      const text = !current ? '🟢 ارسال خودکار گزارش روزانه فعال شد.' : '🔴 ارسال خودکار گزارش غیرفعال شد.';
      await ctx.answerCallbackQuery({ text, show_alert: true });
      try {
        await ctx.editMessageText(this.renderDailyReportHtml(), {
          parse_mode: 'HTML',
          reply_markup: this.getDailyReportKeyboard()
        });
      } catch {}
    });

    // ================= Scheduled Posts UI Callbacks =================
    this.bot.callbackQuery('cb:ali_yakashef_guide', async (ctx) => {
      await ctx.answerCallbackQuery();
      await ctx.reply(
        `📌 <b>راهنمای محتواگذاری کانال یاکاشف الکرب:</b>\n\n` +
        `۱. کافیست فایل، عکس، ویدیو، وویس یا متن خود را در همین گفتگو برای ربات بفرستید.\n` +
        `۲. ربات پیام شما را دریافت کرده و دکمه کانال 🌙 <b>یاکاشف الکرب</b> را به شما نشان می‌دهد.\n` +
        `۳. با کلیک بر روی آن، می‌توانید بین <b>ارسال فوری</b> یا <b>زمان‌بندی (تایم‌بندی)</b> انتخاب نمایید.\n` +
        `۴. پس از ارسال، محتوا به صورت همزمان به پیام‌رسان‌های بله، روبیکا و تلگرام مربوط به یاکاشف الکرب بازنشر خواهد شد.`,
        { parse_mode: 'HTML' }
      );
    });

    this.bot.callbackQuery('cb:goftino_status', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      await ctx.answerCallbackQuery();
      await this.sendGoftinoStatus(ctx, true);
    });

    this.bot.callbackQuery('cb:list_scheduled', async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      await ctx.answerCallbackQuery();
      await this.showScheduledPostsList(ctx, true);
    });

    this.bot.callbackQuery(/^cb:cancel_sched:(.+)$/, async (ctx) => {
      if (!this.isAuthorizedAdmin(ctx.from)) {
        return ctx.answerCallbackQuery({ text: 'دسترسی غیرمجاز' });
      }
      const id = String(ctx.match[1] || '');
      const success = postScheduler.cancelScheduledPost(id);
      if (success) {
        await ctx.answerCallbackQuery({ text: '❌ پست زمان‌بندی‌شده لغو شد.', show_alert: true });
      } else {
        await ctx.answerCallbackQuery({ text: '⚠️ این پست قبلاً اجرا یا لغو شده است.', show_alert: true });
      }
      await this.showScheduledPostsList(ctx, true);
    });

    this.bot.catch((err) => {
      console.error('[Telegram] Error in update handling:', err.message || err);
    });

    this.isRunning = true;
    this.botStartTime = Date.now();
    this.runMaintenanceCleanup();
    if (!this.maintenanceTimer) {
      this.maintenanceTimer = setInterval(() => this.runMaintenanceCleanup(), 6 * 3600_000);
    }
    let isFirstStart = true;
    while (this.isRunning) {
      try {
        // Drop pending updates only on initial startup so posts sent while the bot was offline are skipped,
        // while preserving updates during brief network reconnects.
        await this.bot.api.deleteWebhook({ drop_pending_updates: isFirstStart });
        isFirstStart = false;
        console.log('[Telegram] Starting grammY bot polling...');
        await this.bot.start({
          allowed_updates: ['message', 'channel_post', 'callback_query', 'my_chat_member'],
          onStart: (info) => {
            console.log(`[Telegram] Bot started: @${info.username} (id: ${info.id})`);
          }
        });
      } catch (err: any) {
        if (!this.isRunning) break;
        console.error('[Telegram] Polling interrupted or network error:', err?.message || err);
        console.log('[Telegram] Reconnecting in 5 seconds...');
        await new Promise(r => setTimeout(r, 5000));
      }
    }
  }

  public async showScheduledPostsList(ctx: any, isEdit: boolean = false): Promise<void> {
    const usernameClean = (ctx.from?.username || '').toLowerCase().replace(/^@/, '');
    const isRestricted = this.isRestrictedAdmin(usernameClean);

    let pendingList = postScheduler.getPendingPosts();
    if (isRestricted) {
      pendingList = pendingList.filter(p => p.targetChannelId === 'yakashef' || (p.creatorUsername && this.isRestrictedAdmin(p.creatorUsername)));
    }

    if (pendingList.length === 0) {
      const emptyMsg =
        `⏰ <b>لیست پست‌های زمان‌بندی‌شده</b>\n\n` +
        `هیچ پستی در صف زمان‌بندی وجود ندارد.\n\n` +
        `💡 برای زمان‌بندی، کافیست یک ویدیو، تصویر یا فایل در پی‌وی ربات بفرستید و گزینه «زمان‌بندی ارسال» را انتخاب کنید.`;

      const kb = new InlineKeyboard().text('🔙 بازگشت به منوی اصلی', isRestricted ? 'cb:ali_yakashef_guide' : 'cb:main_menu');
      if (isEdit) {
        try {
          await ctx.editMessageText(emptyMsg, { parse_mode: 'HTML', reply_markup: kb });
          return;
        } catch {}
      }
      await ctx.reply(emptyMsg, { parse_mode: 'HTML', reply_markup: kb });
      return;
    }

    let msg = `⏰ <b>لیست پست‌های در صف زمان‌بندی (${pendingList.length} مورد):</b>\n\n`;
    const kb = new InlineKeyboard();

    for (let i = 0; i < pendingList.length; i++) {
      const p = pendingList[i];
      if (!p) continue;
      const chTitle = p.targetChannelId === 'all'
        ? 'تمام کانال‌ها'
        : (config.settings.channels.find(c => c.id === p.targetChannelId)?.title || p.targetChannelId);

      const mediaFa = p.mediaType === 'video' ? 'ویدیو' : (p.mediaType === 'photo' ? 'تصویر' : (p.mediaType === 'voice' ? 'صوت' : 'فایل'));

      msg +=
        `▫️ <b>مورد #${i + 1}:</b> ${mediaFa} برای <b>${chTitle}</b>\n` +
        `   ⏰ <b>زمان ارسال:</b> <code>${p.scheduledTimeStr}</code>\n` +
        (p.caption ? `   📝 <i>${p.caption.slice(0, 50)}...</i>\n` : '') +
        `   🆔 <code>${p.id}</code>\n\n`;

      kb.text(`❌ لغو مورد #${i + 1}`, `cb:cancel_sched:${p.id}`);
      if (i % 2 === 1) kb.row();
    }
    if (pendingList.length % 2 !== 0) kb.row();

    kb.text('🔄 بروزرسانی لیست', 'cb:list_scheduled')
      .row()
      .text('🔙 بازگشت به منوی اصلی', isRestricted ? 'cb:ali_yakashef_guide' : 'cb:main_menu');

    if (isEdit) {
      try {
        await ctx.editMessageText(msg, { parse_mode: 'HTML', reply_markup: kb });
        return;
      } catch {}
    }
    await ctx.reply(msg, { parse_mode: 'HTML', reply_markup: kb });
  }

  private runMaintenanceCleanup(): void {
    try {
      const now = Date.now();
      const tempDir = join(process.cwd(), 'data', 'temp');
      if (existsSync(tempDir)) {
        const cutoff = now - 24 * 3600_000;
        let removedFiles = 0;
        for (const name of readdirSync(tempDir)) {
          const fullPath = join(tempDir, name);
          try {
            const st = statSync(fullPath);
            if (st.isFile() && st.mtimeMs < cutoff) {
              unlinkSync(fullPath);
              removedFiles++;
            }
          } catch {}
        }
        if (removedFiles > 0) {
          console.log(`[Maintenance] Removed ${removedFiles} expired temp file(s).`);
        }
      }

      for (const [k, v] of this.pendingApprovals.entries()) {
        if ((v.createdAt || v.date || 0) < now - 24 * 3600_000) this.pendingApprovals.delete(k);
      }
      for (const [k, v] of this.pendingSubBrands.entries()) {
        if (v.createdAt < now - 24 * 3600_000) this.pendingSubBrands.delete(k);
      }
      for (const [k, v] of this.pendingUploads.entries()) {
        if (v.date < now - 3600_000) this.pendingUploads.delete(k);
      }
      for (const [k, v] of this.pendingSchedule.entries()) {
        if (v.timestamp < now - 3600_000) this.pendingSchedule.delete(k);
      }
      for (const [k, v] of this.pendingChannelWizard.entries()) {
        if (v.timestamp < now - 3600_000) this.pendingChannelWizard.delete(k);
      }

      botDb.runMaintenance(24);
    } catch (err) {
      console.warn('[Maintenance] Cleanup error:', err);
    }
  }

  private buildSubBrandKeyboard(entry: SubBrandPending): InlineKeyboard {
    const kb = new InlineKeyboard();
    for (let i = 0; i < SUB_BRAND_CHANNELS.length; i++) {
      const ch = SUB_BRAND_CHANNELS[i];
      const checked = entry.selected.has(ch.key);
      kb.text(`${checked ? '✅' : '⬜'} ${ch.title}`, `cb:sb_tog:${entry.id}:${ch.key}`);
      if (i % 2 === 1) kb.row();
    }
    if (SUB_BRAND_CHANNELS.length % 2 !== 0) kb.row();

    kb.text(`🚀 ارسال انتخاب‌شده‌ها (${entry.selected.size})`, `cb:sb_go:${entry.id}`).row();
    kb.text('📢 همه کانال‌ها', `cb:sb_all:${entry.id}`)
      .text('❌ هیچی', `cb:sb_none:${entry.id}`);
    return kb;
  }

  private async promptSubBrandForward(params: {
    mediaType: string;
    fileId?: string;
    text?: string;
    caption?: string;
    isAlbum?: boolean;
    albumItems?: { mediaType: string; fileId: string }[];
  }): Promise<void> {
    if (!this.bot) return;
    const adminIds = config.settings.admin_chat_ids || [];
    if (adminIds.length === 0) return;

    const sbId = `sb_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const entry: SubBrandPending = {
      id: sbId,
      mediaType: params.mediaType,
      fileId: params.fileId,
      text: params.text,
      caption: params.caption,
      isAlbum: params.isAlbum,
      albumItems: params.albumItems,
      selected: new Set<string>(),
      resolved: false,
      createdAt: Date.now()
    };
    this.pendingSubBrands.set(sbId, entry);
    botDb.saveSubBrandPending(sbId, {
      ...entry,
      selected: []
    }, entry.createdAt);

    const preview = escapeHtml((params.caption || params.text || '(بدون متن/کپشن)').slice(0, 260));
    const promptMsg = (
      `🧩 <b>پست جدید در «سیکاپ هلث» منتشر شد!</b>\n\n` +
      `آیا این محتوا به کانال‌های زیربرند مرتبط است که در آن‌ها هم بازنشر شود؟\n\n` +
      `📝 <b>پیش‌نمایش:</b>\n<i>${preview}</i>\n\n` +
      `👇 می‌توانید یک یا چند کانال را تیک بزنید و «ارسال انتخاب‌شده‌ها» را بزنید، یا «همه» / «هیچی» را انتخاب کنید:`
    );

    const kb = this.buildSubBrandKeyboard(entry);
    const previewMediaType = params.isAlbum ? params.albumItems?.[0]?.mediaType : params.mediaType;
    const previewFileId = params.isAlbum ? params.albumItems?.[0]?.fileId : params.fileId;
    // Send only to full admins (not restricted channel-only admins like @AliFallllah)
    const restrictedId = 120433919;
    const deliveredMessages: DeliveredPromptMessage[] = [];
    for (const chatId of adminIds) {
      if (Number(chatId) === restrictedId) continue;
      try {
        const sentMsg = await this.sendMediaOrTextPrompt(chatId, promptMsg, kb, previewMediaType, previewFileId);
        if (sentMsg?.message_id) {
          const sentIsMedia = Boolean(sentMsg?.photo || sentMsg?.video || sentMsg?.animation || sentMsg?.document || sentMsg?.audio || sentMsg?.voice || (previewFileId && previewMediaType && previewMediaType !== 'text'));
          deliveredMessages.push({ chatId, messageId: sentMsg.message_id, isMedia: sentIsMedia });
        }
        console.log(`[SubBrand] Sent PV prompt ${sbId} to admin ${chatId}`);
      } catch (err) {
        console.warn(`[SubBrand] Failed to send PV prompt to ${chatId}:`, err);
      }
    }
    if (deliveredMessages.length > 0) {
      entry.deliveredMessages = deliveredMessages;
      this.pendingSubBrands.set(sbId, entry);
      botDb.saveSubBrandPending(sbId, {
        ...entry,
        selected: Array.from(entry.selected)
      }, entry.createdAt);
    }
  }

  private async sendMediaOrTextPrompt(
    chatId: string | number,
    htmlText: string,
    kb: InlineKeyboard,
    mediaType?: string,
    fileId?: string
  ): Promise<any> {
    if (!this.bot) throw new Error('Bot not initialized');
    if (fileId && mediaType && mediaType !== 'text') {
      const caption = htmlText.slice(0, 1024);
      const opts = { caption, parse_mode: 'HTML' as const, reply_markup: kb };
      try {
        if (mediaType === 'photo') return await this.bot.api.sendPhoto(chatId, fileId, opts);
        if (mediaType === 'video') return await this.bot.api.sendVideo(chatId, fileId, opts);
        if (mediaType === 'animation') return await this.bot.api.sendAnimation(chatId, fileId, opts);
        if (mediaType === 'audio') return await this.bot.api.sendAudio(chatId, fileId, opts);
        if (mediaType === 'voice') return await this.bot.api.sendVoice(chatId, fileId, opts);
        return await this.bot.api.sendDocument(chatId, fileId, opts);
      } catch (mediaErr) {
        console.warn(`[Telegram] Could not attach media (${mediaType}) to prompt, falling back to text:`, mediaErr);
      }
    }
    try {
      return await this.bot.api.sendMessage(chatId, htmlText, { parse_mode: 'HTML', reply_markup: kb });
    } catch {
      return await this.bot.api.sendMessage(chatId, htmlText.replace(/<[^>]*>/g, ''), { reply_markup: kb });
    }
  }

  private async syncAllPromptCopies(
    ctx: any,
    deliveredMessages: DeliveredPromptMessage[] | undefined,
    htmlText: string,
    kb?: InlineKeyboard
  ): Promise<void> {
    await this.editPromptMessage(ctx, htmlText, kb);
    if (!this.bot || !deliveredMessages || deliveredMessages.length === 0) return;

    const currentChatId = String(ctx.chat?.id ?? '');
    const currentMsgId = Number(ctx.callbackQuery?.message?.message_id ?? 0);

    await Promise.allSettled(
      deliveredMessages.map(async (target) => {
        if (String(target.chatId) === currentChatId && target.messageId === currentMsgId) {
          return;
        }
        try {
          if (target.isMedia) {
            await this.bot!.api.editMessageCaption(target.chatId, target.messageId, {
              caption: htmlText.slice(0, 1024),
              parse_mode: 'HTML',
              ...(kb ? { reply_markup: kb } : {})
            });
          } else {
            await this.bot!.api.editMessageText(target.chatId, target.messageId, htmlText, {
              parse_mode: 'HTML',
              ...(kb ? { reply_markup: kb } : {})
            });
          }
        } catch {
          try {
            if (target.isMedia) {
              await this.bot!.api.editMessageCaption(target.chatId, target.messageId, {
                caption: htmlText.replace(/<[^>]*>/g, '').slice(0, 1024),
                ...(kb ? { reply_markup: kb } : {})
              });
            } else {
              await this.bot!.api.editMessageText(target.chatId, target.messageId, htmlText.replace(/<[^>]*>/g, ''), {
                ...(kb ? { reply_markup: kb } : {})
              });
            }
          } catch {}
        }
      })
    );
  }

  private async editPromptMessage(ctx: any, htmlText: string, kb?: InlineKeyboard): Promise<void> {
    const msg = ctx.callbackQuery?.message;
    const isMedia = Boolean(msg?.photo || msg?.video || msg?.animation || msg?.document || msg?.audio || msg?.voice);
    try {
      if (isMedia) {
        await ctx.editMessageCaption({
          caption: htmlText.slice(0, 1024),
          parse_mode: 'HTML',
          ...(kb ? { reply_markup: kb } : {})
        });
      } else {
        await ctx.editMessageText(htmlText, {
          parse_mode: 'HTML',
          ...(kb ? { reply_markup: kb } : {})
        });
      }
    } catch {
      try {
        if (isMedia) {
          await ctx.editMessageCaption({
            caption: htmlText.replace(/<[^>]*>/g, '').slice(0, 1024),
            ...(kb ? { reply_markup: kb } : {})
          });
        } else {
          await ctx.editMessageText(htmlText.replace(/<[^>]*>/g, ''), {
            ...(kb ? { reply_markup: kb } : {})
          });
        }
      } catch {}
    }
  }

  private async dispatchToSubBrandChannels(
    entry: SubBrandPending,
    targets: ReadonlyArray<{ key: string; title: string; telegramId: string; baleId: string }>
  ): Promise<string> {
    if (!this.bot) return '❌ ربات فعال نیست.';
    const replaceAdmin = (s?: string) =>
      (s || '').replace(/@surmelynaAdmin\b/gi, '@sikaapAdmin');

    const cleanCaption = replaceAdmin(entry.caption);
    const cleanText = replaceAdmin(entry.text);

    // Pre-download media once for Bale if Bale is enabled and targets exist
    const baleEnabled = baleService.isEnabled() && baleService.isConfigured();
    let baleSingleMedia: { data: ArrayBuffer; fileName: string } | null = null;
    let baleAlbumMedia: Array<{ mediaType: string; data: ArrayBuffer; fileName: string }> = [];
    let baleDownloadError = '';

    if (baleEnabled) {
      try {
        if (entry.isAlbum && entry.albumItems && entry.albumItems.length > 0) {
          for (const it of entry.albumItems) {
            const dl = await this.downloadTelegramFile(it.fileId);
            baleAlbumMedia.push({ mediaType: it.mediaType, data: dl.data, fileName: dl.fileName });
          }
        } else if (entry.fileId) {
          baleSingleMedia = await this.downloadTelegramFile(entry.fileId);
        }
      } catch (dlErr: any) {
        const msg = dlErr?.message || String(dlErr);
        baleDownloadError = msg.includes('file is too big') ? 'حجم فایل بالای ۲۰ مگابایت' : msg.slice(0, 80);
      }
    }

    const lines = await Promise.all(
      targets.map(async (t) => {
        let tgStatus = '';
        try {
          if (entry.isAlbum && entry.albumItems && entry.albumItems.length > 0) {
            const mediaGroup = entry.albumItems.map((it, idx) => ({
              type: (it.mediaType === 'video' ? 'video' : it.mediaType === 'document' ? 'document' : 'photo') as any,
              media: it.fileId,
              ...(idx === 0 && cleanCaption ? { caption: cleanCaption.slice(0, 1024) } : {})
            }));
            await this.bot!.api.sendMediaGroup(t.telegramId, mediaGroup);
          } else if (entry.fileId) {
            const capOpt = cleanCaption ? { caption: cleanCaption.slice(0, 1024) } : {};
            if (entry.mediaType === 'photo') await this.bot!.api.sendPhoto(t.telegramId, entry.fileId, capOpt);
            else if (entry.mediaType === 'video') await this.bot!.api.sendVideo(t.telegramId, entry.fileId, capOpt);
            else if (entry.mediaType === 'animation') await this.bot!.api.sendAnimation(t.telegramId, entry.fileId, capOpt);
            else if (entry.mediaType === 'audio') await this.bot!.api.sendAudio(t.telegramId, entry.fileId, capOpt);
            else if (entry.mediaType === 'voice') await this.bot!.api.sendVoice(t.telegramId, entry.fileId, capOpt);
            else await this.bot!.api.sendDocument(t.telegramId, entry.fileId, capOpt);
          } else if (cleanText) {
            await this.bot!.api.sendMessage(t.telegramId, cleanText.slice(0, 4096));
          }
          tgStatus = 'تلگرام ✅';
        } catch (err: any) {
          tgStatus = `تلگرام ❌ (${escapeHtml((err?.message || String(err)).slice(0, 60))})`;
        }

        let baleStatus = '';
        if (baleEnabled && t.baleId) {
          if (baleDownloadError) {
            baleStatus = ` | بله ❌ (${escapeHtml(baleDownloadError)})`;
          } else {
            try {
              if (entry.isAlbum && baleAlbumMedia.length > 0) {
                const baleCap = dispatcher.rewriteUtmForPlatform(cleanCaption, 'bale');
                let allOk = true;
                let lastErr = '';
                for (let i = 0; i < baleAlbumMedia.length; i++) {
                  const it = baleAlbumMedia[i];
                  const r = await baleService.sendMedia(it.mediaType, it.data, it.fileName, i === 0 ? baleCap : '', t.baleId);
                  if (!r.success) { allOk = false; lastErr = r.error || 'خطا'; }
                }
                baleStatus = allOk ? ' | بله ✅' : ` | بله ❌ (${escapeHtml(lastErr.slice(0, 60))})`;
              } else if (baleSingleMedia) {
                const baleCap = dispatcher.rewriteUtmForPlatform(cleanCaption, 'bale');
                const r = await baleService.sendMedia(entry.mediaType, baleSingleMedia.data, baleSingleMedia.fileName, baleCap, t.baleId);
                baleStatus = r.success ? ' | بله ✅' : ` | بله ❌ (${escapeHtml((r.error || 'خطا').slice(0, 60))})`;
              } else if (cleanText) {
                const baleTxt = dispatcher.rewriteUtmForPlatform(cleanText, 'bale');
                const r = await baleService.sendText(baleTxt, t.baleId);
                baleStatus = r.success ? ' | بله ✅' : ` | بله ❌ (${escapeHtml((r.error || 'خطا').slice(0, 60))})`;
              }
            } catch (err: any) {
              baleStatus = ` | بله ❌ (${escapeHtml((err?.message || String(err)).slice(0, 60))})`;
            }
          }
        }

        return `• <b>${t.title}</b>: ${tgStatus}${baleStatus}`;
      })
    );
    return lines.join('\n');
  }

  private formatDurationFa(totalSeconds: number): string {
    const s = Math.max(0, Math.floor(totalSeconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return `${h} ساعت و ${m} دقیقه`;
    if (m > 0) return `${m} دقیقه و ${sec} ثانیه`;
    return `${sec} ثانیه`;
  }

  private async sendGoftinoStatus(ctx: Context, editMessage: boolean): Promise<void> {
    const healthUrl = process.env.GOFTINO_HEALTH_URL || 'http://127.0.0.1:3000/health';
    const kb = new InlineKeyboard()
      .text('🔄 بروزرسانی', 'cb:goftino_status')
      .text('🔙 منوی اصلی', 'cb:main_menu');

    let text = '';
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        status?: string;
        uptimeSeconds?: number;
        pausedChatsCount?: number;
        catalog?: { count?: number; syncedAt?: string | null };
        ai?: {
          aiStatus?: 'ok' | 'down';
          models?: Array<{ model: string; status: string; cooldownRemainingSec: number }>;
          faqCacheSize?: number;
          stats?: {
            aiRequests?: number;
            localReplies?: number;
            cacheHits?: number;
            promptTokens?: number;
            completionTokens?: number;
            totalTokens?: number;
            lastError?: string | null;
            lastErrorAt?: string | null;
          };
        };
      };

      const aiOk = data.ai?.aiStatus === 'ok';
      const aiBadge = aiOk ? '🟢 متصل و آماده' : '🔴 قطع / در انتظار';
      const modelsLines = (data.ai?.models || []).map((m, idx) => {
        const state =
          m.status === 'ready'
            ? '🟢 آماده'
            : `🟡 استراحت (${this.formatDurationFa(m.cooldownRemainingSec)})`;
        return `  ${idx + 1}. <code>${escapeHtml(m.model)}</code> — ${state}`;
      });

      const st = data.ai?.stats || {};
      const lines = [
        `💬 <b>وضعیت ربات گفتینو</b>`,
        ``,
        `• سرویس: 🟢 آنلاین (<code>${this.formatDurationFa(data.uptimeSeconds || 0)}</code>)`,
        `• هوش مصنوعی: ${aiBadge}`,
        `• کاتالوگ: <b>${data.catalog?.count ?? 0}</b> محصول`,
        `• چت‌های ارجاع به پشتیبان: <b>${data.pausedChatsCount ?? 0}</b>`,
        ``,
        `🤖 <b>مدل‌ها (به ترتیب اولویت):</b>`,
        ...(modelsLines.length > 0 ? modelsLines : ['  • مدلی ثبت نشده']),
        ``,
        `📊 <b>آمار از زمان روشن شدن:</b>`,
        `  • درخواست AI: <b>${st.aiRequests ?? 0}</b> | پاسخ فوری/کش (۰ توکن): <b>${(st.localReplies ?? 0) + (st.cacheHits ?? 0)}</b>`,
        `  • توکن ورودی: <code>${(st.promptTokens ?? 0).toLocaleString('en-US')}</code> | خروجی: <code>${(st.completionTokens ?? 0).toLocaleString('en-US')}</code>`,
        `  • جمع کل توکن: <b>${(st.totalTokens ?? 0).toLocaleString('en-US')}</b> | کش FAQ: <b>${data.ai?.faqCacheSize ?? 0}</b>`,
      ];

      if (st.lastError) {
        lines.push('', `⚠️ <b>آخرین خطا:</b> <code>${escapeHtml(st.lastError)}</code>`);
      }

      text = lines.join('\n');
    } catch (err: any) {
      text =
        `💬 <b>وضعیت ربات گفتینو</b>\n\n` +
        `🔴 <b>سرویس گفتینو در دسترس نیست!</b>\n` +
        `❌ خطا: <code>${escapeHtml(err?.message || String(err))}</code>`;
    }

    try {
      if (editMessage) {
        await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: kb });
      } else {
        await ctx.reply(text, { parse_mode: 'HTML', reply_markup: kb });
      }
    } catch (err: any) {
      const msg = String(err?.description || err?.message || '');
      if (!msg.includes('message is not modified')) {
        await ctx.reply(text, { parse_mode: 'HTML', reply_markup: kb }).catch(() => {});
      }
    }
  }

  public async stop(): Promise<void> {
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    if (this.bot && this.isRunning) {
      await this.bot.stop();
      this.isRunning = false;
    }
  }
}

export const telegramBot = TelegramBotManager.getInstance();
