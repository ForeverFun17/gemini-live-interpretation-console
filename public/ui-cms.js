/**
 * 全局 UI 文案与图标配置系统 (Headless CMS 模式)
 * 彻底解耦前台展示层与功能逻辑代码
 * 支持在云端 KV 存储、动态加载、双语切换、以及“指哪打哪”原位可视化编辑器
 */
(() => {
  'use strict';

  // ---------- 1. 内建矢量 SVG 图标库 (Lucide 风格 · 统一 16px / 1.5 stroke) ----------
  const ICON_LIBRARY = {
    'mic': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>`,
    'mic-off': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><line x1="2" x2="22" y1="2" y2="22"/><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2"/><path d="M5 10v2a7 7 0 0 0 12 5"/><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12"/><line x1="12" x2="12" y1="19" y2="22"/></svg>`,
    'radio': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.1 19.1 19"/></svg>`,
    'headphones': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3"/></svg>`,
    'speaker': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect width="16" height="20" x="4" y="2" rx="2"/><circle cx="12" cy="14" r="4"/><line x1="12" x2="12.01" y1="6" y2="6"/></svg>`,
    'volume-2': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`,
    'volume-x': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" x2="16" y1="9" y2="15"/><line x1="16" x2="22" y1="9" y2="15"/></svg>`,
    'play': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>`,
    'pause': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect width="4" height="16" x="6" y="4" rx="1"/><rect width="4" height="16" x="14" y="4" rx="1"/></svg>`,
    'square': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="5" y="5" rx="2"/></svg>`,
    'zap': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>`,
    'activity': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>`,
    'sliders': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="10" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="8" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="12" y2="3"/><line x1="1" x2="7" y1="14" y2="14"/><line x1="9" x2="15" y1="8" y2="8"/><line x1="17" x2="23" y1="16" y2="16"/></svg>`,
    'globe': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" x2="22" y1="12" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>`,
    'server': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/></svg>`,
    'cpu': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2"/><path d="M15 20v2"/><path d="M2 15h2"/><path d="M2 9h2"/><path d="M20 15h2"/><path d="M20 9h2"/><path d="M9 2v2"/><path d="M9 20v2"/></svg>`,
    'languages': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg>`,
    'message-square': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
    'repeat': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>`,
    'sparkles': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg>`,
    'book-open': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>`,
    'shield': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>`,
    'lock': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`,
    'unlock': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>`,
    'bell': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>`,
    'file-text': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>`,
    'trash-2': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>`,
    'download': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>`,
    'upload': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/></svg>`,
    'plus': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" x2="12" y1="5" y2="19"/><line x1="5" x2="19" y1="12" y2="12"/></svg>`,
    'refresh-cw': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>`,
    'settings': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>`,
    'check': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
    'alert-triangle': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" x2="12" y1="9" y2="13"/><line x1="12" x2="12.01" y1="17" y2="17"/></svg>`,
    'info': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="16" y2="12"/><line x1="12" x2="12.01" y1="8" y2="8"/></svg>`,
    'chevron-down': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`,
    'arrow-down': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" x2="12" y1="5" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>`,
    'clock': `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`,
  };

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 渲染图标：严格仅渲染内置 SVG 或转义后的安全字符，杜绝 XSS
  function renderIcon(iconKey, extraCls = '') {
    if (!iconKey || iconKey === 'none') return '';
    const clean = String(iconKey).trim();
    const safeCls = String(extraCls || '').replace(/[^a-zA-Z0-9_\-\s]/g, '');
    if (Object.prototype.hasOwnProperty.call(ICON_LIBRARY, clean)) {
      return `<span class="ui-icon-svg ${safeCls}" data-icon-key="${clean}" aria-hidden="true">${ICON_LIBRARY[clean]}</span>`;
    }
    return `<span class="ui-icon-glyph ${safeCls}" data-icon-key="${escapeHtml(clean)}" aria-hidden="true">${escapeHtml(clean.slice(0, 4))}</span>`;
  }

  // ---------- 2. 默认全局 UI 文案与图标数据源 (Unslop 导播台全量字典) ----------
  const DEFAULT_UI_CONFIG = {
    // 头部与品牌
    'app_title': { text: { zh: '同声传译控台', en: 'Interpretation Console' }, icon: 'radio' },
    'app_sub': { text: { zh: 'Gemini Live', en: 'Gemini Live' }, icon: 'none' },
    'lang_toggle': { text: { zh: 'English', en: '中文' }, icon: 'globe' },
    'status_idle': { text: { zh: '待机', en: 'Standby' }, icon: 'none' },
    'status_connecting': { text: { zh: '连接中', en: 'Connecting' }, icon: 'none' },
    'status_live': { text: { zh: '同传在线', en: 'On Air' }, icon: 'none' },
    'status_paused': { text: { zh: '已暂停', en: 'Paused' }, icon: 'none' },
    'status_error': { text: { zh: '连接异常', en: 'Fault' }, icon: 'none' },

    // 底栏健康度与实时链路遥测监控条
    'hm_good': { text: { zh: '健康: 优', en: 'Good' }, icon: 'none' },
    'hm_fair': { text: { zh: '健康: 良', en: 'Fair' }, icon: 'none' },
    'hm_poor': { text: { zh: '健康: 波动', en: 'Poor' }, icon: 'none' },
    'hm_live': { text: { zh: '实时', en: 'Live' }, icon: 'none' },
    'hm_avg': { text: { zh: '均', en: 'Avg' }, icon: 'none' },
    'hm_min': { text: { zh: '低', en: 'Min' }, icon: 'none' },
    'hm_max': { text: { zh: '高', en: 'Max' }, icon: 'none' },
    'hm_load': { text: { zh: '负载', en: 'Load' }, icon: 'none' },
    'hm_traffic': { text: { zh: '流量', en: 'Data' }, icon: 'none' },

    // 语言与音色
    'label_target_lang': { text: { zh: '目标语言', en: 'Target Language' }, icon: 'none' },
    'label_voice': { text: { zh: '播报音色', en: 'Voice Timbre' }, icon: 'none' },
    'label_multi_voice': { text: { zh: '多音色', en: 'Multi-Voice' }, icon: 'none' },
    'multi_voice_title': { text: { zh: '角色快切', en: 'Role Hotkeys' }, icon: 'none' },
    'multi_voice_delay': { text: { zh: '新声延迟', en: 'Delay' }, icon: 'none' },
    'multi_voice_config': { text: { zh: '自定义', en: 'Edit' }, icon: 'sliders' },

    // 音源与监听增益
    'label_audio_source': { text: { zh: '音源通道', en: 'Audio Input' }, icon: 'none' },
    'src_mic': { text: { zh: '麦克风', en: 'Mic' }, icon: 'mic' },
    'src_system': { text: { zh: '系统内录', en: 'System' }, icon: 'speaker' },
    'label_vol': { text: { zh: '监听增益', en: 'Output Gain' }, icon: 'none' },
    'check_mic_proc': { text: { zh: '软降噪', en: 'Noise Cancel' }, icon: 'none' },
    'check_transcripts': { text: { zh: '双语字幕', en: 'Subtitles' }, icon: 'none' },
    'check_echo_target': { text: { zh: '目标语回传', en: 'Echo Target' }, icon: 'none' },

    // 高级连接与设备抽屉
    'label_advanced_drawer': { text: { zh: '路线与设备', en: 'Route & Audio' }, icon: 'sliders' },
    'label_conn_mode': { text: { zh: '连接路线', en: 'Connection Route' }, icon: 'none' },
    'conn_hf': { text: { zh: '反代', en: 'Proxy' }, icon: 'server' },
    'conn_direct': { text: { zh: '直连', en: 'Direct' }, icon: 'globe' },
    'label_proxy_route': { text: { zh: '反代线路', en: 'Proxy Route' }, icon: 'none' },
    'proxy_route_auto': { text: { zh: '自动 (最低延迟)', en: 'Auto (Lowest Latency)' }, icon: 'none' },
    'proxy_route_empty': { text: { zh: '暂无可用线路 (请后台配置)', en: 'No routes configured' }, icon: 'none' },
    'label_parallel_backup': { text: { zh: '双线并行', en: 'Dual Standby' }, icon: 'none' },
    'label_jitter_buf': { text: { zh: '防卡顿缓冲', en: 'Anti-Stutter Buffer' }, icon: 'none' },
    'jitter_ready': { text: { zh: '平滑待命', en: 'Ready' }, icon: 'none' },
    'jitter_streaming': { text: { zh: '连贯播报', en: 'Streaming' }, icon: 'none' },
    'jitter_buffering': { text: { zh: '缓冲蓄水', en: 'Buffering' }, icon: 'none' },
    'label_in_dev': { text: { zh: '输入设备', en: 'Input Device' }, icon: 'none' },
    'label_out_dev': { text: { zh: '监听输出', en: 'Output Device' }, icon: 'none' },
    'label_code': { text: { zh: '访问密码', en: 'Passcode' }, icon: 'none' },
    'ph_code': { placeholder: { zh: '输入访问密码', en: 'Enter passcode' } },
    'label_key': { text: { zh: 'API 密钥', en: 'API Key' }, icon: 'none' },
    'ph_key': { placeholder: { zh: '留空使用服务端密钥，或输入自定义密钥', en: 'Leave blank for server key, or enter custom key' } },

    // 声学抗串音门与近讲 EQ
    'gate_title': { text: { zh: '抗串音噪声门', en: 'Noise Gate' }, icon: 'none' },
    'proximity_eq_label': { text: { zh: '近讲低频削减', en: 'Proximity EQ' }, icon: 'none' },
    'gate_muted': { text: { zh: '静音阻断', en: 'Gated' }, icon: 'none' },
    'gate_hold': { text: { zh: '尾音保持', en: 'Hold' }, icon: 'none' },
    'gate_open': { text: { zh: '信号放行', en: 'Open' }, icon: 'none' },
    'gate_thresh': { text: { zh: '门限阈值', en: 'Threshold' }, icon: 'none' },
    'gate_guide': { text: { zh: '底噪留在线左，贴麦发言越过右侧放行；亮红灯请稍离麦', en: 'Keep bleed left of line; speak past right; back off on CLIP' }, icon: 'none' },

    // 麦克风直出透传
    'pt_idle': { text: { zh: '按住原声直出 (双击锁定)', en: 'Hold for Direct Mic (Double-tap to lock)' }, icon: 'mic' },
    'pt_active': { text: { zh: '原声直出中 (松开恢复同传)', en: 'Direct Mic On Air (Release to resume)' }, icon: 'radio' },
    'pt_locked': { text: { zh: '原声直出已锁定 (单击或快捷键退出)', en: 'Direct Mic Locked (Click or hotkey to exit)' }, icon: 'lock' },
    'pt_tip': { text: { zh: '按住透传原声，长按5s或双击锁定', en: 'Hold to bypass; 5s or 2x tap to lock' }, icon: 'none' },
    'hotkey_label': { text: { zh: '热键', en: 'Key' }, icon: 'none' },

    // 操作控制
    'btn_start': { text: { zh: '开始同传', en: 'Start Booth' }, icon: 'play' },
    'btn_pause': { text: { zh: '暂停', en: 'Pause' }, icon: 'pause' },
    'btn_resume': { text: { zh: '继续同传', en: 'Resume' }, icon: 'play' },
    'btn_stop': { text: { zh: '停止', en: 'Stop' }, icon: 'square' },
    'btn_stop_confirm': { text: { zh: '确认停止?', en: 'Confirm Stop?' }, icon: 'alert-triangle' },

    // 统计与积压
    'stat_backlog': { text: { zh: '待播缓冲', en: 'Backlog' }, icon: 'none' },
    'btn_jump_latest': { text: { zh: '追至实时', en: 'Jump Live' }, icon: 'zap' },
    'label_catchup': { text: { zh: '保调追赶', en: 'Catch-up' }, icon: 'none' },
    'stat_reconnects': { text: { zh: '重连', en: 'Reconnects' }, icon: 'none' },
    'unit_times': { text: { zh: '次', en: '' }, icon: 'none' },

    // 字幕
    'subs_title': { text: { zh: '双语监听字幕台', en: 'Bilingual Stage Monitor' }, icon: 'none' },
    'subs_clear': { text: { zh: '清屏', en: 'Clear' }, icon: 'trash-2' },
    'subs_jump_bottom': { text: { zh: '回到底部', en: 'Latest' }, icon: 'arrow-down' },
    'subs_source': { text: { zh: '拾音原文', en: 'Source Input' }, icon: 'none' },
    'subs_target': { text: { zh: '同传译文', en: 'Translated Output' }, icon: 'none' },
    'subs_empty_src': { text: { zh: '等待输入音频…', en: 'Waiting for input audio…' }, icon: 'none' },
    'subs_empty_dst': { text: { zh: '同传译文将在此实时呈现…', en: 'Translated output will appear here…' }, icon: 'none' },

    // 页脚
    'link_admin': { text: { zh: '后台配置', en: 'Admin' }, icon: 'settings' },
  };

  // 内存配置对象
  let activeUiConfig = JSON.parse(JSON.stringify(DEFAULT_UI_CONFIG));
  let currentLanguage = localStorage.getItem('app_lang') || 'zh';

  // 安全读取词条纯文本
  function getText(key, lang = currentLanguage, fallback = '') {
    const item = activeUiConfig?.[key] || DEFAULT_UI_CONFIG[key];
    if (item?.text) {
      return item.text[lang] ?? item.text['zh'] ?? fallback;
    }
    return fallback;
  }

  // ---------- 3. 加载与持久化 ----------
  async function fetchUiConfig() {
    try {
      const res = await fetch('/api/ui-config');
      if (res.ok) {
        const data = await res.json();
        if (data && data.custom) {
          activeUiConfig = deepMerge(JSON.parse(JSON.stringify(DEFAULT_UI_CONFIG)), data.custom);
          localStorage.setItem('ui_custom_config', JSON.stringify(activeUiConfig));
          return activeUiConfig;
        }
      }
    } catch (_) {}

    try {
      const local = localStorage.getItem('ui_custom_config');
      if (local) {
        activeUiConfig = deepMerge(JSON.parse(JSON.stringify(DEFAULT_UI_CONFIG)), JSON.parse(local));
      }
    } catch (_) {}

    return activeUiConfig;
  }

  function deepMerge(target, source) {
    const out = { ...target };
    for (const key in source) {
      if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
        out[key] = deepMerge(target[key] || {}, source[key]);
      } else {
        out[key] = source[key];
      }
    }
    return out;
  }

  // 渲染单个元素 (统一严格转义，杜绝 XSS)
  function renderElementWithKey(el, key, dict = activeUiConfig, lang = currentLanguage) {
    const item = dict[key] || DEFAULT_UI_CONFIG[key];
    if (!item) return;

    const text = item.text ? (item.text[lang] ?? item.text['zh'] ?? '') : '';
    const safeText = escapeHtml(text);
    const iconHtml = item.icon && item.icon !== 'none' ? renderIcon(item.icon, 'ui-item-icon') : '';

    if (iconHtml) {
      el.innerHTML = `${iconHtml}<span class="ui-text-val">${safeText}</span>`;
    } else {
      el.innerHTML = `<span class="ui-text-val">${safeText}</span>`;
    }
  }

  // ---------- 4. 渲染应用到 DOM 元素 ----------
  function applyUi(config = activeUiConfig, lang = currentLanguage) {
    currentLanguage = lang;
    const dict = config || DEFAULT_UI_CONFIG;

    // 1. 静态复合元素 data-ui (文本严格转义 + 图标)
    document.querySelectorAll('[data-ui]').forEach((el) => {
      const key = el.getAttribute('data-ui');
      if (key) renderElementWithKey(el, key, dict, lang);
    });

    // 2. 动态运行态元素 data-ui-dynamic
    // 若元素标注了 data-ui-raw="1" (例如 "缓冲蓄水 62%" 或 "4s 后重连")，由 app.js 自行按当前语言重绘，此处不覆写
    document.querySelectorAll('[data-ui-dynamic]').forEach((el) => {
      if (el.getAttribute('data-ui-raw') === '1') return;
      const key = el.getAttribute('data-ui-dynamic');
      if (key) renderElementWithKey(el, key, dict, lang);
    });

    // 3. 纯文本绑定 data-ui-text (严格使用 textContent)
    document.querySelectorAll('[data-ui-text]').forEach((el) => {
      const key = el.getAttribute('data-ui-text');
      const item = dict[key] || DEFAULT_UI_CONFIG[key];
      if (!item || !item.text) return;
      el.textContent = item.text[lang] ?? item.text['zh'] ?? '';
    });

    // 4. 纯图标绑定 data-ui-icon
    document.querySelectorAll('[data-ui-icon]').forEach((el) => {
      const key = el.getAttribute('data-ui-icon');
      const item = dict[key] || DEFAULT_UI_CONFIG[key];
      if (!item || !item.icon) return;
      el.innerHTML = renderIcon(item.icon, 'ui-item-icon');
    });

    // 5. 输入框占位符绑定 data-ui-ph
    document.querySelectorAll('[data-ui-ph]').forEach((el) => {
      const key = el.getAttribute('data-ui-ph');
      const item = dict[key] || DEFAULT_UI_CONFIG[key];
      if (!item || !item.placeholder) return;
      el.placeholder = item.placeholder[lang] ?? item.placeholder['zh'] ?? '';
    });

    // 6. 提示或 Title 绑定 data-ui-hint
    document.querySelectorAll('[data-ui-hint]').forEach((el) => {
      const key = el.getAttribute('data-ui-hint');
      const item = dict[key] || DEFAULT_UI_CONFIG[key];
      if (!item) return;
      const titleText = item.hint ? (item.hint[lang] ?? item.hint['zh'] ?? '') : (item.text ? (item.text[lang] ?? '') : '');
      if (titleText) el.title = titleText;
    });

    // 7. 空态伪元素占位绑定 data-ui-empty -> data-empty
    document.querySelectorAll('[data-ui-empty]').forEach((el) => {
      const key = el.getAttribute('data-ui-empty');
      const item = dict[key] || DEFAULT_UI_CONFIG[key];
      if (!item || !item.text) return;
      el.setAttribute('data-empty', item.text[lang] ?? item.text['zh'] ?? '');
    });
  }

  // 辅助接口：供 app.js 安全更新动态状态元素，确保切换语言时保持当前运行态
  function setDynamicUi(el, keyOrRawText, isRaw = false) {
    if (!el) return;
    if (isRaw) {
      el.setAttribute('data-ui-raw', '1');
      el.textContent = String(keyOrRawText ?? '');
    } else {
      el.removeAttribute('data-ui-raw');
      el.setAttribute('data-ui-dynamic', keyOrRawText);
      renderElementWithKey(el, keyOrRawText, activeUiConfig, currentLanguage);
    }
  }

  // ---------- 5. “指哪打哪” 原位可视化装修编辑器 (Visual In-Context Editor) ----------
  let isEditMode = false;
  let activeEditingKey = null;
  let activeEditingElement = null;
  let toastTimer = null;

  function showCmsToast(message, isOk = true) {
    let toast = $('cmsToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'cmsToast';
      document.body.appendChild(toast);
    }
    toast.className = isOk ? 'cms-toast ok show' : 'cms-toast err show';
    toast.textContent = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('show');
    }, 3600);
  }

  function initVisualEditor() {
    const urlParams = new URLSearchParams(window.location.search);
    const shouldEnable = urlParams.get('edit') === '1' || sessionStorage.getItem('cms_edit_active') === '1';

    injectVisualEditorStyles();
    createFloatingAdminBar();
    createInPlacePopover();
    createIconPickerModal();
    createPasswordModal();

    if (shouldEnable) {
      enableEditMode(true);
    }
  }

  function injectVisualEditorStyles() {
    if (document.getElementById('cms-editor-styles')) return;
    const style = document.createElement('style');
    style.id = 'cms-editor-styles';
    style.textContent = `
      .ui-icon-svg {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 16px;
        height: 16px;
        flex: none;
        fill: none;
        color: currentColor;
      }
      .ui-icon-svg svg {
        width: 16px;
        height: 16px;
      }
      .ui-icon-glyph {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-style: normal;
        width: 16px;
        height: 16px;
      }

      #cmsVisualBar {
        position: fixed;
        top: 0;
        left: 0;
        right: 0;
        z-index: 999999;
        background: #121110;
        border-bottom: 1px solid rgba(239, 233, 222, 0.14);
        color: #efe9de;
        padding: 8px 20px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
        font-family: inherit;
        font-size: 13px;
        transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      #cmsVisualBar.hidden-bar {
        transform: translateY(-120%);
        pointer-events: none;
      }
      .cms-bar-left {
        display: flex;
        align-items: center;
        gap: 12px;
      }
      .cms-badge {
        background: #252320;
        border: 1px solid rgba(239, 233, 222, 0.14);
        color: #efe9de;
        padding: 4px 10px;
        border-radius: 6px;
        font-size: 12px;
        font-weight: 500;
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .cms-badge-dot {
        width: 6px;
        height: 6px;
        background: #e08224;
        border-radius: 50%;
      }
      .cms-bar-controls {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .cms-btn {
        background: #1c1a18;
        color: #efe9de;
        border: 1px solid rgba(239, 233, 222, 0.12);
        border-radius: 6px;
        height: 32px;
        padding: 0 12px;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), border-color 150ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .cms-btn:hover {
        background: #252320;
        border-color: rgba(239, 233, 222, 0.22);
      }
      .cms-btn.primary {
        background: #efe9de;
        border-color: #efe9de;
        color: #121110;
        font-weight: 500;
      }
      .cms-btn.primary:hover {
        background: #ddd5c7;
      }
      .cms-btn.danger {
        color: #e5484d;
      }
      .cms-btn.danger:hover {
        background: rgba(229, 72, 77, 0.12);
      }
      .cms-btn.active {
        background: #4cc38a;
        border-color: #4cc38a;
        color: #121110;
      }

      body.cms-editing-active [data-ui],
      body.cms-editing-active [data-ui-dynamic],
      body.cms-editing-active [data-ui-text],
      body.cms-editing-active [data-ui-icon],
      body.cms-editing-active [data-ui-ph] {
        position: relative;
        cursor: pointer !important;
        outline: 1px dashed rgba(224, 130, 36, 0.45);
        outline-offset: 2px;
        border-radius: 4px;
        transition: outline-color 140ms cubic-bezier(0.22, 1, 0.36, 1), background-color 140ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      body.cms-editing-active [data-ui]:hover,
      body.cms-editing-active [data-ui-dynamic]:hover,
      body.cms-editing-active [data-ui-text]:hover,
      body.cms-editing-active [data-ui-icon]:hover,
      body.cms-editing-active [data-ui-ph]:hover {
        outline: 1.5px solid #e08224 !important;
        background-color: rgba(224, 130, 36, 0.12) !important;
      }

      #cmsPopover {
        position: absolute;
        z-index: 1000000;
        background: #1c1a18;
        border: 1px solid rgba(239, 233, 222, 0.16);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
        border-radius: 12px;
        padding: 16px;
        width: 320px;
        color: #efe9de;
        font-family: inherit;
        font-size: 13px;
        display: none;
      }
      .cms-popover-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 12px;
        padding-bottom: 8px;
        border-bottom: 1px solid rgba(239, 233, 222, 0.08);
      }
      .cms-popover-title {
        font-weight: 500;
        font-size: 12px;
        color: #857f75;
        font-family: "JetBrains Mono", Consolas, monospace;
      }
      .cms-popover-close {
        background: transparent;
        border: none;
        color: #857f75;
        cursor: pointer;
        font-size: 14px;
        padding: 4px;
        height: auto;
      }
      .cms-popover-row {
        margin-bottom: 12px;
      }
      .cms-popover-label {
        display: block;
        font-size: 12px;
        color: #aaa398;
        margin-bottom: 4px;
      }
      .cms-popover-input {
        width: 100%;
        box-sizing: border-box;
        background: #121110;
        border: 1px solid rgba(239, 233, 222, 0.12);
        border-radius: 8px;
        padding: 8px 10px;
        color: #efe9de;
        font-size: 13px;
        font-family: inherit;
      }
      .cms-popover-input:focus {
        border-color: #e08224;
        outline: none;
      }
      .cms-icon-preview-btn {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        background: #121110;
        border: 1px solid rgba(239, 233, 222, 0.12);
        border-radius: 8px;
        padding: 8px 12px;
        color: #efe9de;
        cursor: pointer;
        font-size: 13px;
        margin-top: 4px;
      }
      .cms-icon-preview-btn:hover {
        border-color: #e08224;
      }

      #cmsIconModal,
      #cmsPwdModal {
        position: fixed;
        inset: 0;
        z-index: 1000001;
        background: rgba(0, 0, 0, 0.72);
        display: none;
        align-items: center;
        justify-content: center;
        padding: 16px;
      }
      .cms-icon-dialog,
      .cms-pwd-dialog {
        background: #1c1a18;
        border: 1px solid rgba(239, 233, 222, 0.14);
        border-radius: 12px;
        width: 520px;
        max-width: 95vw;
        max-height: 85vh;
        display: flex;
        flex-direction: column;
        color: #efe9de;
      }
      .cms-pwd-dialog {
        width: 380px;
        padding: 20px;
        gap: 12px;
      }
      .cms-icon-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 16px;
        border-bottom: 1px solid rgba(239, 233, 222, 0.08);
      }
      .cms-icon-search-wrap {
        padding: 12px 16px;
        border-bottom: 1px solid rgba(239, 233, 222, 0.08);
      }
      .cms-icon-search {
        width: 100%;
        background: #121110;
        border: 1px solid rgba(239, 233, 222, 0.12);
        border-radius: 8px;
        padding: 8px 12px;
        color: #efe9de;
        font-size: 13px;
        box-sizing: border-box;
      }
      .cms-icon-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(76px, 1fr));
        gap: 8px;
        padding: 16px;
        overflow-y: auto;
        max-height: 50vh;
      }
      .cms-icon-card {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 6px;
        padding: 12px 4px;
        background: #161513;
        border: 1px solid rgba(239, 233, 222, 0.08);
        border-radius: 8px;
        cursor: pointer;
        transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), border-color 150ms cubic-bezier(0.22, 1, 0.36, 1);
        color: #aaa398;
      }
      .cms-icon-card:hover {
        background: #252320;
        border-color: #e08224;
        color: #efe9de;
      }
      .cms-icon-card-name {
        font-size: 11px;
        color: #857f75;
        max-width: 68px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-family: "JetBrains Mono", Consolas, monospace;
      }
      .cms-toast {
        position: fixed;
        top: 60px;
        right: 20px;
        z-index: 1000002;
        max-width: 360px;
        padding: 10px 14px;
        border-radius: 8px;
        font-size: 12px;
        font-weight: 500;
        background: #1c1a18;
        color: #efe9de;
        border: 1px solid rgba(239, 233, 222, 0.16);
        opacity: 0;
        transform: translateY(-6px);
        pointer-events: none;
        transition: opacity 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .cms-toast.show {
        opacity: 1;
        transform: translateY(0);
      }
      .cms-toast.ok {
        border-color: rgba(76, 195, 138, 0.45);
        color: #4cc38a;
      }
      .cms-toast.err {
        border-color: rgba(229, 72, 77, 0.5);
        color: #e5484d;
      }
    `;
    document.head.appendChild(style);
  }

  // ---------- 6. 创建悬浮装修条 ----------
  function createFloatingAdminBar() {
    if (document.getElementById('cmsVisualBar')) return;
    const bar = document.createElement('div');
    bar.id = 'cmsVisualBar';
    bar.className = 'hidden-bar';
    bar.innerHTML = `
      <div class="cms-bar-left">
        <div class="cms-badge">
          <span class="cms-badge-dot"></span>
          <span>原位可视化编辑模式</span>
        </div>
        <div style="font-size:12px; color:#aaa398;">
          点击页面任意文案、按钮、占位提示或图标即可原位修改
        </div>
      </div>
      <div class="cms-bar-controls">
        <button type="button" id="cmsLangToggle" class="cms-btn" title="切换编辑中英文文案">
          当前语言: <strong id="cmsLangName">中文</strong>
        </button>
        <button type="button" id="cmsPreviewToggle" class="cms-btn" title="在可点交互模式与编辑模式间切换">
          实机交互预览
        </button>
        <button type="button" id="cmsResetBtn" class="cms-btn danger" title="重置回默认配置">
          恢复默认
        </button>
        <button type="button" id="cmsSaveBtn" class="cms-btn primary" title="保存所有修改到 Cloudflare KV">
          保存到云端 KV
        </button>
        <button type="button" id="cmsExitBtn" class="cms-btn" title="退出编辑模式">
          退出
        </button>
      </div>
    `;
    document.body.appendChild(bar);

    $('cmsLangToggle').onclick = () => {
      const next = currentLanguage === 'zh' ? 'en' : 'zh';
      currentLanguage = next;
      $('cmsLangName').textContent = next === 'zh' ? '中文' : 'English';
      applyUi(activeUiConfig, next);
      if (activeEditingKey && activeEditingElement) {
        openPopover(activeEditingElement, activeEditingKey);
      }
    };

    $('cmsPreviewToggle').onclick = () => {
      const btn = $('cmsPreviewToggle');
      if (document.body.classList.contains('cms-editing-active')) {
        document.body.classList.remove('cms-editing-active');
        btn.classList.add('active');
        btn.textContent = '返回编辑模式';
        closePopover();
      } else {
        document.body.classList.add('cms-editing-active');
        btn.classList.remove('active');
        btn.textContent = '实机交互预览';
      }
    };

    $('cmsResetBtn').onclick = () => {
      if (confirm('确定要将所有 UI 文案与图标恢复为系统默认值吗？')) {
        activeUiConfig = JSON.parse(JSON.stringify(DEFAULT_UI_CONFIG));
        localStorage.removeItem('ui_custom_config');
        applyUi(activeUiConfig, currentLanguage);
        closePopover();
        showCmsToast('已恢复默认配置，请点击保存以同步到云端 KV', true);
      }
    };

    $('cmsSaveBtn').onclick = saveConfigToKv;
    $('cmsExitBtn').onclick = () => enableEditMode(false);
  }

  // ---------- 7. 原位悬浮 Popover 气泡 ----------
  function createInPlacePopover() {
    if (document.getElementById('cmsPopover')) return;
    const pop = document.createElement('div');
    pop.id = 'cmsPopover';
    pop.innerHTML = `
      <div class="cms-popover-header">
        <span class="cms-popover-title" id="cmsPopKey">key_name</span>
        <button type="button" class="cms-popover-close" id="cmsPopCloseBtn">✕</button>
      </div>
      <div id="cmsPopContent"></div>
    `;
    document.body.appendChild(pop);

    $('cmsPopCloseBtn').onclick = closePopover;

    document.addEventListener('click', (e) => {
      if (!isEditMode || !document.body.classList.contains('cms-editing-active')) return;

      if (
        e.target.closest('#cmsVisualBar') ||
        e.target.closest('#cmsPopover') ||
        e.target.closest('#cmsIconModal') ||
        e.target.closest('#cmsPwdModal')
      ) {
        return;
      }

      const target = e.target.closest('[data-ui], [data-ui-dynamic], [data-ui-text], [data-ui-icon], [data-ui-ph]');
      if (target) {
        e.preventDefault();
        e.stopPropagation();
        const key = target.getAttribute('data-ui') ||
                    target.getAttribute('data-ui-dynamic') ||
                    target.getAttribute('data-ui-text') ||
                    target.getAttribute('data-ui-icon') ||
                    target.getAttribute('data-ui-ph');
        if (key) openPopover(target, key);
      } else {
        closePopover();
      }
    }, true);
  }

  function openPopover(el, key) {
    activeEditingKey = key;
    activeEditingElement = el;

    let item = activeUiConfig[key];
    if (!item) {
      item = activeUiConfig[key] = { text: { zh: '', en: '' }, icon: 'none' };
    }

    const pop = $('cmsPopover');
    $('cmsPopKey').textContent = key;

    const lang = currentLanguage;
    const langLabel = lang === 'zh' ? '中文' : 'English';
    const isInput = el.tagName === 'INPUT' || el.hasAttribute('data-ui-ph');

    let html = '';

    if (isInput || item.placeholder) {
      const curPh = item.placeholder ? (item.placeholder[lang] ?? '') : '';
      html += `
        <div class="cms-popover-row">
          <label class="cms-popover-label">占位提示词 (${langLabel})</label>
          <input type="text" id="cmsInputPh" class="cms-popover-input" value="${escapeHtml(curPh)}" />
        </div>
      `;
    }

    const curText = item.text ? (item.text[lang] ?? '') : '';
    html += `
      <div class="cms-popover-row">
        <label class="cms-popover-label">展示文案 (${langLabel})</label>
        <textarea id="cmsInputText" class="cms-popover-input" rows="2" style="resize:vertical;">${escapeHtml(curText)}</textarea>
      </div>
    `;

    const curIcon = item.icon || 'none';
    html += `
      <div class="cms-popover-row" style="margin-bottom:0;">
        <label class="cms-popover-label">关联图标 (Icon)</label>
        <button type="button" id="cmsPickIconBtn" class="cms-icon-preview-btn">
          <span id="cmsPopIconSample">${renderIcon(curIcon)}</span>
          <span id="cmsPopIconName" style="color:#aaa398; font-family:monospace;">${escapeHtml(curIcon)}</span>
          <span style="margin-left:auto; font-size:12px; color:#e08224;">更换 ▾</span>
        </button>
      </div>
    `;

    $('cmsPopContent').innerHTML = html;

    const textInput = $('cmsInputText');
    if (textInput) {
      textInput.oninput = () => {
        if (!item.text) item.text = { zh: '', en: '' };
        item.text[lang] = textInput.value;
        applyUi(activeUiConfig, lang);
      };
    }

    const phInput = $('cmsInputPh');
    if (phInput) {
      phInput.oninput = () => {
        if (!item.placeholder) item.placeholder = { zh: '', en: '' };
        item.placeholder[lang] = phInput.value;
        applyUi(activeUiConfig, lang);
      };
    }

    $('cmsPickIconBtn').onclick = () => {
      openIconModal((selectedIcon) => {
        item.icon = selectedIcon;
        $('cmsPopIconSample').innerHTML = renderIcon(selectedIcon);
        $('cmsPopIconName').textContent = selectedIcon;
        applyUi(activeUiConfig, lang);
      });
    };

    pop.style.display = 'block';
    const rect = el.getBoundingClientRect();
    const scrollY = window.scrollY || window.pageYOffset;
    const scrollX = window.scrollX || window.pageXOffset;

    let top = rect.bottom + scrollY + 8;
    let left = rect.left + scrollX;

    if (left + 320 > window.innerWidth - 16) {
      left = Math.max(16, window.innerWidth - 336);
    }
    if (top + 220 > window.innerHeight + scrollY) {
      top = Math.max(scrollY + 60, rect.top + scrollY - 220);
    }

    pop.style.top = top + 'px';
    pop.style.left = left + 'px';
  }

  function closePopover() {
    const pop = $('cmsPopover');
    if (pop) pop.style.display = 'none';
    activeEditingKey = null;
    activeEditingElement = null;
  }

  // ---------- 8. 视觉图标选择器模态窗 ----------
  let iconModalCallback = null;

  function createIconPickerModal() {
    if (document.getElementById('cmsIconModal')) return;
    const modal = document.createElement('div');
    modal.id = 'cmsIconModal';
    modal.innerHTML = `
      <div class="cms-icon-dialog">
        <div class="cms-icon-header">
          <h3 style="margin:0; font-size:15px; font-weight:500;">选择线性图标</h3>
          <button type="button" id="cmsIconModalClose" style="background:transparent; border:none; color:#857f75; font-size:16px; cursor:pointer; height:auto;">✕</button>
        </div>
        <div class="cms-icon-search-wrap">
          <input type="text" id="cmsIconSearchInput" class="cms-icon-search" placeholder="搜索图标名称 (如 mic, play, globe, server)" />
        </div>
        <div id="cmsIconGrid" class="cms-icon-grid"></div>
      </div>
    `;
    document.body.appendChild(modal);

    $('cmsIconModalClose').onclick = () => { modal.style.display = 'none'; };
    modal.onclick = (e) => {
      if (e.target === modal) modal.style.display = 'none';
    };

    $('cmsIconSearchInput').oninput = (e) => {
      renderIconGrid(e.target.value.trim().toLowerCase());
    };
  }

  function openIconModal(callback) {
    iconModalCallback = callback;
    const modal = $('cmsIconModal');
    modal.style.display = 'flex';
    $('cmsIconSearchInput').value = '';
    renderIconGrid('');
  }

  function renderIconGrid(filter = '') {
    const grid = $('cmsIconGrid');
    grid.innerHTML = '';

    const noneCard = document.createElement('div');
    noneCard.className = 'cms-icon-card';
    noneCard.innerHTML = `<span style="font-size:12px; color:#857f75;">无</span><span class="cms-icon-card-name">none</span>`;
    noneCard.onclick = () => {
      if (iconModalCallback) iconModalCallback('none');
      $('cmsIconModal').style.display = 'none';
    };
    grid.appendChild(noneCard);

    for (const name in ICON_LIBRARY) {
      if (!Object.prototype.hasOwnProperty.call(ICON_LIBRARY, name)) continue;
      if (filter && !name.includes(filter)) continue;
      const card = document.createElement('div');
      card.className = 'cms-icon-card';
      card.innerHTML = `
        <span>${renderIcon(name)}</span>
        <span class="cms-icon-card-name" title="${name}">${name}</span>
      `;
      card.onclick = () => {
        if (iconModalCallback) iconModalCallback(name);
        $('cmsIconModal').style.display = 'none';
      };
      grid.appendChild(card);
    }
  }

  // ---------- 8.5 页面内安全密码模态框 (替代明文 window.prompt) ----------
  let pwdModalResolver = null;

  function createPasswordModal() {
    if (document.getElementById('cmsPwdModal')) return;
    const modal = document.createElement('div');
    modal.id = 'cmsPwdModal';
    modal.innerHTML = `
      <form id="cmsPwdForm" class="cms-pwd-dialog">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <h3 style="margin:0; font-size:14px; font-weight:500;">授权保存到云端 KV</h3>
          <button type="button" id="cmsPwdCancelIcon" class="cms-popover-close">✕</button>
        </div>
        <div style="font-size:12px; color:#aaa398;">请输入管理密码以提交界面文案配置。</div>
        <input type="password" id="cmsPwdInput" class="cms-popover-input" autocomplete="current-password" placeholder="输入管理密码" />
        <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:4px;">
          <button type="button" id="cmsPwdCancelBtn" class="cms-btn">取消</button>
          <button type="submit" id="cmsPwdConfirmBtn" class="cms-btn primary">确认保存</button>
        </div>
      </form>
    `;
    document.body.appendChild(modal);

    const closeWith = (val) => {
      modal.style.display = 'none';
      $('cmsPwdInput').value = '';
      if (pwdModalResolver) {
        const fn = pwdModalResolver;
        pwdModalResolver = null;
        fn(val);
      }
    };

    $('cmsPwdCancelIcon').onclick = () => closeWith(null);
    $('cmsPwdCancelBtn').onclick = () => closeWith(null);
    modal.onclick = (e) => { if (e.target === modal) closeWith(null); };
    modal.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeWith(null);
      }
    });
    $('cmsPwdForm').onsubmit = (e) => {
      e.preventDefault();
      closeWith($('cmsPwdInput').value);
    };
  }

  function requestAdminPasswordModal() {
    createPasswordModal();
    const modal = $('cmsPwdModal');
    modal.style.display = 'flex';
    setTimeout(() => $('cmsPwdInput')?.focus(), 20);
    return new Promise((resolve) => {
      pwdModalResolver = resolve;
    });
  }

  // ---------- 9. 保存到云端 KV ----------
  async function saveConfigToKv() {
    let pwd = sessionStorage.getItem('cms_admin_password') || '';
    if (!pwd) {
      pwd = await requestAdminPasswordModal();
      if (!pwd) return;
    }

    const saveBtn = $('cmsSaveBtn');
    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';

    try {
      const res = await fetch('/api/ui-config', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'x-admin-password': pwd,
        },
        body: JSON.stringify(activeUiConfig),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        showCmsToast(data.error || '保存失败，请检查管理密码或 KV 绑定', false);
        sessionStorage.removeItem('cms_admin_password');
        return;
      }

      sessionStorage.setItem('cms_admin_password', pwd);
      localStorage.setItem('ui_custom_config', JSON.stringify(activeUiConfig));
      showCmsToast('UI 文案与图标配置已保存到云端 KV', true);
    } catch (err) {
      showCmsToast('网络请求失败: ' + err.message, false);
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = '保存到云端 KV';
    }
  }

  function enableEditMode(enable) {
    isEditMode = enable;
    const bar = $('cmsVisualBar');
    if (enable) {
      sessionStorage.setItem('cms_edit_active', '1');
      bar.classList.remove('hidden-bar');
      document.body.classList.add('cms-editing-active');
      document.body.style.paddingTop = '48px';
      $('cmsLangName').textContent = currentLanguage === 'zh' ? '中文' : 'English';
    } else {
      sessionStorage.removeItem('cms_edit_active');
      bar.classList.add('hidden-bar');
      document.body.classList.remove('cms-editing-active');
      document.body.style.paddingTop = '';
      closePopover();
      if (window.location.search.includes('edit=1')) {
        try {
          const u = new URL(window.location.href);
          u.searchParams.delete('edit');
          window.history.replaceState({}, '', u.toString());
        } catch (_) {}
      }
    }
  }

  const $ = (id) => document.getElementById(id);

  window.UI_CMS = {
    DEFAULT_CONFIG: DEFAULT_UI_CONFIG,
    ICON_LIBRARY,
    escapeHtml,
    renderIcon,
    t: getText,
    setDynamic: setDynamicUi,
    fetchConfig: fetchUiConfig,
    getConfig: () => activeUiConfig,
    setConfig: (newCfg) => { activeUiConfig = newCfg; applyUi(newCfg, currentLanguage); },
    apply: applyUi,
    initVisualEditor,
    enableEditMode,
    saveToKv: saveConfigToKv,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      fetchUiConfig().then(() => {
        applyUi(activeUiConfig, currentLanguage);
        initVisualEditor();
      });
    });
  } else {
    fetchUiConfig().then(() => {
      applyUi(activeUiConfig, currentLanguage);
      initVisualEditor();
    });
  }
})();
