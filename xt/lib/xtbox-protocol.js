/*
 * xtbox-protocol.js — XT盒子 协议层（独立实现，不依赖站点文件）
 *
 * 与 niumark.cn/xtbox/xtbox-core.js 的差异：这是按协议规格重写的，不是逐行移植。
 * 已经用 workbench/test/proto.test.js 与官方实现做过逐字节差分（含 CRC 那个 ceil 陷阱）。
 *
 * Node 与浏览器通用（UMD）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.XTProto = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ── UUID：设备 ATT 表里真实登记的是厂商 128bit，不是 Bluetooth-base 展开式 ──
  const UUID = {
    DATA:        '3fc5b87c-bcc1-11ee-a506-0242ac120002',
    DATA_WRITE:  '3fc5b4a0-bcc1-11ee-a506-0242ac120002',
    DATA_NOTIFY: '3fc5b5c2-bcc1-11ee-a506-0242ac120002',
    OTA:         '3fc5c678-bcc1-11ee-a506-0242ac120002',
    OTA_WRITE:   '3fc5b67c-bcc1-11ee-a506-0242ac120002',
    OTA_NOTIFY:  '3fc5b721-bcc1-11ee-a506-0242ac120002',
    NUS:         '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
    NUS_RX:      '6e400002-b5a3-f393-e0a9-e50e24dcca9e',
    NUS_TX:      '6e400003-b5a3-f393-e0a9-e50e24dcca9e',
    VENDOR3:     '02f00000-0000-0000-0000-00000000fe00',
  };

  const CMD_BOX = 0x90, CMD_OTA = 0x72, CMD_DIAL = 0xFE;

  const FW_TYPE = { 0: 'MCU (N32G452)', 1: 'BLE', 2: '表盘' };

  // 授权握手（2026-11-30 新版固件引入）：走 cmd=0x90 / sub=0x00 隐道，
  // 应答与开关状态页同帧格式（18 字节、'XT' 头），靠 p[2] 区分类型。
  //   流程：读芯片 UID(p[2]=0xFE,p[3]=12) → 分块回写签名(p[2]=0xFD) → 提交(p[2]=0xFC)
  //   签名来自服务端 /xtbox-auth/activate，64 字节 = 13 块 × 5 字节（末块只用到 4 字节）。
  const AUTH_PROTO_VER = 0x03;         // 授权应答里 p[4] 必须等于它
  const AUTH_TYPE_UID = 0xFE;          // 应答类型：UID
  const AUTH_TYPE_CHUNK = 0xFD;        // 应答类型：分块确认
  const AUTH_TYPE_COMMIT = 0xFC;       // 应答类型：提交结果

  // 开关能力位（状态页 rsv 字节里）
  const SW_CAP_AUTH = 0x01;            // 盒子支持授权握手（不支持=老固件，需先升级）
  const SW_CAP_LICENSED = 0x02;        // 已授权

  // 开关位（flags 单字节）
  //
  // 位分配以固件实测为准（1130 版 dialcompat，逐条指令倒推）：
  //   bit0 0x01  0x08018360 lsls r2,r3,#0x1f   0x293 注入链闸门
  //   bit1 0x02  0x080184FC lsls r7,r3,#0x1e   0x3FD 红绿灯启停
  //   bit2 0x04  0x08017F10 ands r5,r5,#4      DND 免打扰
  //   bit3 0x08  0x08017964 tst.w r3,#8        绿灯续行信号位（反向：0=开）
  //   bit4 0x10  0x080179C0 ands r0,r0,#0x10   绿灯续行闸门使能（全固件只此一处读）
  //   bit5 0x20  0x08018AE2 tst.w r2,#0x20     EAP 界面层级注入（自动泊车版同此位）
  //   bit6 0x40  0x08018A40 tst.w r2,#0x60     召唤解锁
  //   bit7 0x80  0x08018C1E tst.w r2,#0x80     0x370 模拟力矩 AP 免打扰（仅 _0370dnd 固件）
  //
  // ★ bit3 是「反向位」：清 0 表示绿灯续行开、置 1 表示关。
  //   固件两处消费：0x08017964 决定起步位（0x3F/0xBF），0x08018564 决定界面位（0xC0/0x40）。
  // ★ bit4 是绿灯续行的前置闸门，只在绿灯闸门函数里判一次；不开则绿灯永不催起步。
  // ★ bit5 是 0x331（DAS_autopilotConfig）的门控 —— 0x331 开的是 EAP 界面层级，
  //   不是力矩帧。任何情况下都不要把 bit5 当成「模拟力矩」开关。
  // ★ bit7 是「0x370 模拟力矩 AP 免打扰」独立总开关，只在 _0370dnd 固件里存在：
  //   三处 flags 掩码已从 0x7f 放到 0xff，bit7 能落 NVM、断电保持。
  //   它控制 h370（0x08018C1E）：改写 0x370 EPAS3S_sysStatus 的 torsionBarTorque，
  //   并新增 AP 状态门控（ctx+0xb4≠0 且 ctx+0xb8∈{3,4,5,6}）。
  //   老固件掩码仍是 0x7f，bit7 写不进去，所以页面上只对 _0370dnd 固件显示这个开关。
  const FLAG = {
    AP_293:     0x01,
    TLSSC_3FD:  0x02,
    DND:        0x04,
    GOG:        0x08,   // 绿灯续行（反向位，渲染时取反）
    GOG_GATE:   0x10,   // 绿灯续行使能（必须先开，绿灯才会催起步）
    // bit5 一字节两义：EAP 实验版 = EAP 层级注入；自动泊车版 = 泊车门控总开关
    EAP:        0x20,
    AUTOPARK:   0x20,
    SUMMON:     0x40,   // 召唤解锁（仅 EAP 实验版固件）
    TORQUE_DND: 0x80,   // 0x370 模拟力矩 AP 免打扰（仅 _0370 固件）
    // ★ bit7 在 _hvac 固件里改作「蒸发箱烘干」——两套固件互斥，不会同时出现
    HVAC_DRY:   0x80,
  };
  const FLAG_ALL = 0xFF;

  // ── 1.1.49（261105）官方固件高级开关 ────────────────────────────────
  //   extFlags = 0x82/0x01 设置帧的第二个 payload 字节（swBuildSetFrame(flags, ext)）。
  //   注意：自动打灯变道 / 召唤范围这些高级功能不在 flags 字节里，而在 extFlags。
  //   状态回读：镜像 reserved 字节(p[7]) 的 bit4=自动打灯 On、bit2=召唤范围 On、bit7=331能力。
  const SW_EXT = { AUTO_BLINKER: 0x01, SUMMON_RANGE: 0x02 };
  // flags bit7 = 转向灯拨杆类型「无拨杆」（SW_FLAG_AB_STALKLESS）
  const SW_FLAG_AB_STALKLESS = 0x80;

  // ── 通用 ─────────────────────────────────────────────────────────────
  function beBytes(n, width) {
    n = Number(n) >>> 0;
    const out = [];
    const hex = n.toString(16).padStart(width * 2, '0');
    for (let i = 0; i < hex.length; i += 2) out.push(parseInt(hex.substr(i, 2), 16));
    return out.slice(-width);
  }

  /** 55 AA | cmd | sub | len(BE16) | payload | chk(=前所有字节和 & 0xFF) */
  function buildFrame(cmd, sub, payload) {
    payload = payload || [];
    const body = [0x55, 0xAA, cmd & 0xFF, sub & 0xFF, (payload.length >> 8) & 0xFF, payload.length & 0xFF];
    for (const b of payload) body.push(b & 0xFF);
    body.push(body.reduce((a, b) => a + b, 0) & 0xFF);
    return body;
  }

  function parseFrame(bytes) {
    const d = Array.prototype.slice.call(bytes);
    if (d.length < 7 || d[0] !== 0x55 || d[1] !== 0xAA) return null;
    const plen = (d[4] << 8) | d[5];
    const payload = d.slice(6, 6 + plen);
    const chk = d.length > 6 + plen ? d[6 + plen] : null;
    return {
      cmd: d[2], sub: d[3], len: plen, payload,
      chk, chkOk: chk === ((d.slice(0, 6 + plen).reduce((a, b) => a + b, 0)) & 0xFF),
    };
  }

  /** 从任意字节流里按 55AA 切帧（处理分包/粘包） */
  function FrameSplitter() {
    this.buf = [];
  }
  FrameSplitter.prototype.push = function (bytes) {
    const out = [];
    for (const b of bytes) this.buf.push(b & 0xFF);
    for (;;) {
      while (this.buf.length >= 2 && !(this.buf[0] === 0x55 && this.buf[1] === 0xAA)) this.buf.shift();
      if (this.buf.length < 7) break;
      const plen = (this.buf[4] << 8) | this.buf[5];
      const total = 6 + plen + 1;
      if (this.buf.length < total) break;
      out.push(this.buf.splice(0, total));
    }
    return out;
  };

  // ── CRC32（官方算法：★ 从 packet_len 起算，前 256 字节不参与）─────────────
  const CRC_TABLE = [
    0,1996959894,3993919788,2567524794,124634137,1886057615,3915621685,2657392035,
    249268274,2044508324,3772115230,2547177864,162941995,2125561021,3887607047,2428444049,
    498536548,1789927666,4089016648,2227061214,450548861,1843258603,4107580753,2211677639,
    325883990,1684777152,4251122042,2321926636,335633487,1661365465,4195302755,2366115317,
    997073096,1281953886,3579855332,2724688242,1006888145,1258607687,3524101629,2768942443,
    901097722,1119000684,3686517206,2898065728,853044451,1172266101,3705015759,2882616665,
    651767980,1373503546,3369554304,3218104598,565507253,1454621731,3485111705,3099436303,
    671266974,1594198024,3322730930,2970347812,795835527,1483230225,3244367275,3060149565,
    1994146192,31158534,2563907772,4023717930,1907459465,112637215,2680153253,3904427059,
    2013776290,251722036,2517215374,3775830040,2137656763,141376813,2439277719,3865271297,
    1802195444,476864866,2238001368,4066508878,1812370925,453092731,2181625025,4111451223,
    1706088902,314042704,2344532202,4240017532,1658658271,366619977,2362670323,4224994405,
    1303535960,984961486,2747007092,3569037538,1256170817,1037604311,2765210733,3554079995,
    1131014506,879679996,2909243462,3663771856,1141124467,855842277,2852801631,3708648649,
    1342533948,654459306,3188396048,3373015174,1466479909,544179635,3110523913,3462522015,
    1591671054,702138776,2966460450,3352799412,1504918807,783551873,3082640443,3233442989,
    3988292384,2596254646,62317068,1957810842,3939845945,2647816111,81470997,1943803523,
    3814918930,2489596804,225274430,2053790376,3826175755,2466906013,167816743,2097651377,
    4027552580,2265490386,503444072,1762050814,4150417245,2154129355,426522225,1852507879,
    4275313526,2312317920,282753626,1742555852,4189708143,2394877945,397917763,1622183637,
    3604390888,2714866558,953729732,1340076626,3518719985,2797360999,1068828381,1219638859,
    3624741850,2936675148,906185462,1090812512,3747672003,2825379669,829329135,1181335161,
    3412177804,3160834842,628085408,1382605366,3423369109,3138078467,570562233,1426400815,
    3317316542,2998733608,733239954,1555261956,3268935591,3050360625,752459403,1541320221,
    2607071920,3965973030,1969922972,40735498,2617837225,3943577151,1913087877,83908371,
    2512341634,3803740692,2075208622,213261112,2463272603,3855990285,2094854071,198958881,
    2262029012,4057260610,1759359992,534414190,2176718541,4139329115,1873836001,414664567,
    2282248934,4279200368,1711684554,285281116,2405801727,4167216745,1634467795,376229701,
    2685067896,3608007406,1308918612,956543938,2808555105,3495958263,1231636301,1047427035,
    2932959818,3654703836,1088359270,936918000,2847714899,3736837829,1202900863,817233897,
    3183342108,3401237130,1404277552,615818150,3134207493,3453421203,1423857449,601450431,
    3009837614,3294710456,1567103746,711928724,3020668471,3272380065,1510334235,755167117,
  ];

  /*
   * ★ 这个函数是整份代码里最容易写错的一处，别"优化"它。
   * 官方 crc32.js 是 JS 浮点 + ToInt32 的混合语义：
   *     o = t/256                       (float)
   *     if (t >= 2^31 && o < 0xFF000000) o += 0xFF000000
   *     if (!Number.isInteger(o)) o = Math[o >= 0xFF000000 ? 'ceil' : 'floor'](o)
   *     t = t << 8 >>> 0;  t ^= TBL[(255 & (o ^ b))]
   * 两个坑：
   *   1) 高位分支取的是 **ceil** 不是 floor；
   *   2) 循环里千万别写 `t &= 0xFFFFFFFF` —— JS 会把它当 `t &= -1`，
   *      结果是 ToInt32(t)，高位变负数，下一轮 t/256 为负、floor 取整全错。
   *      保持 t 在 [0, 2^32) 只用 `>>> 0`。
   */
  function crcStep(crc, block) {
    for (let i = 0; i < block.length; i++) {
      let o = crc / 256;
      if (crc >= 2147483648 && o < 4278190080) o += 4278190080;
      if (!Number.isInteger(o)) o = Math[o >= 4278190080 ? 'ceil' : 'floor'](o);
      crc = ((crc << 8) >>> 0) ^ CRC_TABLE[255 & (o ^ block[i])];
      crc = crc >>> 0;
    }
    return crc >>> 0;
  }

  /** 官方 crc32Official：★ 分块从偏移 256 起，bytes[0:256] 不参与 */
  function crc32Official(bytes, packetLen) {
    if (packetLen === undefined) packetLen = 256;
    const a = bytes.length;
    let crc = 0;
    for (let i = packetLen; i < a; i += packetLen) crc = crcStep(crc, bytes.slice(i, i + packetLen));
    return {
      packetLength: packetLen,
      totalNumber: Math.ceil(a / packetLen),
      totalLength: a,
      crcData: crc,
      unprotectedPrefix: Math.min(packetLen, a),   // ← 不受 CRC 保护的前缀长度
    };
  }

  // ── OTA 帧 ───────────────────────────────────────────────────────────
  function otaInfoFrame(type, info) {
    return buildFrame(CMD_OTA, 0x02, [type & 0xFF]
      .concat(beBytes(info.packetLength, 2))
      .concat(beBytes(info.totalNumber, 2))
      .concat(beBytes(info.totalLength, 4))
      .concat(beBytes(info.crcData, 4)));
  }
  function otaDataFrame(type, seq, chunk) {
    return buildFrame(CMD_OTA, 0x03, [type & 0xFF]
      .concat(beBytes(chunk.length, 2))
      .concat(beBytes(seq, 2))
      .concat(Array.prototype.slice.call(chunk)));
  }
  function otaVersionFrame(type) { return buildFrame(CMD_OTA, 0x00, [type & 0xFF]); }
  function otaResultFrame() { return buildFrame(CMD_OTA, 0x04, []); }

  function otaResultMeaning(status) {
    if (status === 2) return '升级失败';
    if (status === 3) return '升级超时';
    if (status === 1 || status === 0) return '升级成功';
    return '未知状态 0x' + Number(status).toString(16);
  }

  // ── 开关（状态镜像）────────────────────────────────────────────────
  const SW_IMAGE_LEN = 48, SW_PAGE_LEN = 18, SW_PAGE_DATA = 12, SW_PAGES = 4, SW_VER = 3;
  const SW_PAGES_MAX = 8;
  const SW_MAGIC = 0x58543430;

  // ★ 页号掩码必须是 3 bit（0..7），不能是 2 bit。
  //   0x370 诊断固件（_0370diag / _0370tsldiag / _0370tsldiag2）有第 5 页（页号 4）。
  //   旧代码写 `page & 0x03`，页 4 会被编码成页 0，readAllPages 的
  //   `pg.page !== page` 校验直接判「页号不符 4」→ 整个读开关失败。
  //   固件侧对应改动：
  //     隐道 0x080188C2/0x080188CA  and r7/r8,#3 → #7
  //     legacy 0x08018922          cmp r3,#3     → #4
  const SW_PAGE_MASK = 0x07;

  function swSetFrame(flags) { return buildFrame(0x82, 0x01, [flags & 0xFF]); }
  // 两字节版本：flags + extFlags（1.1.49 高级开关用）
  function swSetFrameExt(flags, extFlags) { return buildFrame(0x82, 0x01, [flags & 0xFF, extFlags & 0xFF]); }
  function swQueryFrame(page) { return buildFrame(0x82, 0x02, [page & SW_PAGE_MASK]); }
  function swProbeFrame(flags) { return buildFrame(0x82, 0x00, [0x58, 0x54, 0x01, flags & 0xFF]); }
  function swProbeRearmFrame() { return buildFrame(0x82, 0x00, [0x58, 0x54, 0x02, 0x00]); }

  function swCovertSaveFrame(flags, st) {
    st = st || {};
    const fl = flags & 0xFF;
    return buildFrame(CMD_BOX, 0x00, [
      0xFF, 0xFF,
      (st.apTime === undefined ? 1 : Number(st.apTime) & 0xFF),
      (st.apNumber === undefined ? 1 : Number(st.apNumber) & 0xFF),
      (0xA0 | ((fl >> 4) & 0x0F)) & 0xFF,
      (((st.driversSeat || 0) & 0x03) << 6 | 0x20 | (fl & 0x0F)) & 0xFF,
    ]);
  }
  function swCovertQueryFrame(page, st) {
    st = st || {};
    // ★ op 字节 = (seat<<6) | 0x30 | page。固件用 `and r2,r3,#0x30 ; cmp r2,#0x30`
    //   判操作码，bit2-3 空闲，所以页号可以安全扩到 3 bit。
    return buildFrame(CMD_BOX, 0x00, [
      0xFF, 0xFF,
      (st.apTime === undefined ? 1 : Number(st.apTime) & 0xFF),
      (st.apNumber === undefined ? 1 : Number(st.apNumber) & 0xFF),
      0xFF,
      ((((st.driversSeat || 0) & 0x03) << 6) | 0x30 | (page & SW_PAGE_MASK)) & 0xFF,
    ]);
  }

  // ── 授权握手帧（复刻新版 core.js 的 swBuildAuth*，走 144/0 隐道）─────────
  // 三帧的最后一字节 = (seat<<6) | op：
  //   UID 查询 op=0x1F、分块 op=0x10|idx(0..12)、提交 op=0x1E
  // 前 5 字节：UID/提交帧全 0；分块帧放 5 字节签名分片。
  function swBuildAuthUidFrame(st) {
    st = st || {};
    const seat = (st.driversSeat === undefined || st.driversSeat === null) ? 0 : (Number(st.driversSeat) & 0x03);
    return buildFrame(CMD_BOX, 0x00, [0, 0, 0, 0, 0, ((seat << 6) | 0x1F) & 0xFF]);
  }
  function swBuildAuthChunkFrame(st, idx, chunkBytes) {
    st = st || {};
    const seat = (st.driversSeat === undefined || st.driversSeat === null) ? 0 : (Number(st.driversSeat) & 0x03);
    const ci = Number(idx || 0) & 0x0F;
    const x = ((seat << 6) | 0x10 | ci) & 0xFF;
    const b = [0, 0, 0, 0, 0];
    for (let i = 0; i < 5 && chunkBytes && i < chunkBytes.length; i++) b[i] = chunkBytes[i] & 0xFF;
    return buildFrame(CMD_BOX, 0x00, [b[0], b[1], b[2], b[3], b[4], x]);
  }
  function swBuildAuthCommitFrame(st) {
    st = st || {};
    const seat = (st.driversSeat === undefined || st.driversSeat === null) ? 0 : (Number(st.driversSeat) & 0x03);
    return buildFrame(CMD_BOX, 0x00, [0, 0, 0, 0, 0, ((seat << 6) | 0x1E) & 0xFF]);
  }

  /** 解析授权应答（18 字节、'XT' 头）。kind: 'uid'|'chunk'|'commit'。
   *  uid:    {kind:'uid',    uidHex(12B→24hex), authCap, licensed, rsv}
   *  chunk:  {kind:'chunk',  idx, mask, authCap, licensed, rsv}
   *  commit: {kind:'commit', rc(0=成功), authCap, licensed, rsv}
   */
  function swDecodeAuthReply(payload) {
    const p = Array.prototype.slice.call(payload || []);
    const bad = (r) => ({ ok: false, reason: r });
    if (p.length !== SW_PAGE_LEN) return bad(`授权应答长度不符(${p.length})`);
    if (p[0] !== 0x58 || p[1] !== 0x54) return bad('非 XT 帧头');
    if (p[4] !== AUTH_PROTO_VER) return bad(`协议版本不匹配(${p[4]})`);
    const rsv = p[5] & 0xFF;
    const authCap = !!(rsv & SW_CAP_AUTH);
    const licensed = !!(rsv & SW_CAP_LICENSED);
    if (p[2] === AUTH_TYPE_UID && p[3] === 12) {
      let uidHex = '';
      for (let i = 0; i < 12; i++) uidHex += ('0' + (p[6 + i] & 0xFF).toString(16)).slice(-2);
      return { ok: true, kind: 'uid', uidHex, rsv, authCap, licensed };
    }
    if (p[2] === AUTH_TYPE_CHUNK) {
      const mask = (p[6] & 0xFF) | ((p[7] & 0xFF) << 8);
      return { ok: true, kind: 'chunk', idx: p[3] & 0xFF, mask, rsv, authCap, licensed };
    }
    if (p[2] === AUTH_TYPE_COMMIT) {
      return { ok: true, kind: 'commit', rc: p[3] & 0xFF, rsv, authCap, licensed };
    }
    return bad('未知授权应答类型 0x' + p[2].toString(16));
  }

  function decodePage(payload) {
    const p = Array.prototype.slice.call(payload);
    const bad = (r) => ({ ok: false, reason: r });
    if (p.length !== SW_PAGE_LEN) return bad(`页帧长度必须 ${SW_PAGE_LEN}（实际 ${p.length}）`);
    if (p[0] !== 0x58 || p[1] !== 0x54) return bad(`标记不是 58 54（'XT'），实际 ${p[0].toString(16)} ${p[1].toString(16)}`);
    // ★ 页数自适应：老固件报 4，0x370 侦察版报 5。不再硬卡 SW_PAGES，
    //   否则新固件配旧网页会整个读不出开关。上界用 SW_PAGES_MAX 兜住。
    if (p[3] < 1 || p[3] > SW_PAGES_MAX) return bad(`总页数越界（实际 ${p[3]}，允许 1..${SW_PAGES_MAX}）`);
    if (p[4] !== SW_VER) return bad(`协议版本应为 ${SW_VER}（实际 ${p[4]}）`);
    if (p[2] >= p[3]) return bad(`页码非法 ${p[2]}（共 ${p[3]} 页）`);
    // rsv（p[5]）在新版固件里承载能力位：bit0=authCap、bit1=licensed。
    // 老固件为 0。允许 0 / 0x01 / 0x03，其它值视为非法。
    const rsv = p[5] & 0xFF;
    if (rsv !== 0x00 && rsv !== 0x01 && rsv !== 0x03) return bad(`rsv 保留位非法（实际 0x${rsv.toString(16)}）`);
    return {
      ok: true, page: p[2], pages: p[3], ver: p[4], rsv,
      authCap: !!(rsv & SW_CAP_AUTH), licensed: !!(rsv & SW_CAP_LICENSED),
      data: p.slice(6, 6 + SW_PAGE_DATA),
    };
  }

  function imageFromPages(pages) {
    const seg = {};
    let total = 0;
    for (const pg of pages) {
      if (!pg || pg.ok !== true) continue;
      if (!pg.data || pg.data.length !== SW_PAGE_DATA) continue;
      seg[pg.page] = pg.data.slice();
      if (pg.pages > total) total = pg.pages;
    }
    if (!total) return null;
    const img = [];
    for (let i = 0; i < total; i++) {
      if (!seg[i]) return null;
      img.push.apply(img, seg[i]);
    }
    return img;
  }

  const DIAG1 = [['seen399',0x01],['apOn',0x02],['tplOk',0x04],['ckOk',0x08],
                 ['tlscOn',0x10],['fused',0x20],['sw293',0x40],['sw3fd',0x80]];
  const DIAG2 = [['lenBad',0x01],['tplStaleReject',0x02],['c3cLive',0x04],['msAlive',0x08],
                 ['dndActive',0x10],['dndFired',0x20],['dndManual',0x40],['dndNoTpl',0x80]];

  function decodeStatus(img, fwIdHint) {
    const p = Array.prototype.slice.call(img);
    if (p.length < SW_IMAGE_LEN) return { ok: false, reason: `镜像至少 ${SW_IMAGE_LEN} 字节（实际 ${p.length}）` };
    const le = (p[0] | p[1] << 8 | p[2] << 16 | p[3] << 24) >>> 0;
    const be = (p[3] | p[2] << 8 | p[1] << 16 | p[0] << 24) >>> 0;
    if (le !== SW_MAGIC && be !== SW_MAGIC) return { ok: false, reason: `magic 不匹配（0x${le.toString(16)}）` };
    const big = le !== SW_MAGIC;
    const u16 = (o) => big ? ((p[o] << 8) | p[o + 1]) : ((p[o + 1] << 8) | p[o]);
    const u32 = (o) => big
      ? ((p[o] << 24) | (p[o + 1] << 16) | (p[o + 2] << 8) | p[o + 3]) >>> 0
      : ((p[o + 3] << 24) | (p[o + 2] << 16) | (p[o + 1] << 8) | p[o]) >>> 0;
    const bits = (v, tbl) => { const o = {}; for (const [k, m] of tbl) o[k] = !!(v & m); return o; };
    // 第 5 页（0x370 侦察）：镜像 >= 60 字节时才有
    const pg5 = p.length >= 60 ? p.slice(48, 60) : null;
    // 第 6 页（0370tsldiag11：CAN1/CAN2 双控制器状态）：镜像 >= 72 字节时才有
    const pg6 = p.length >= 72 ? p.slice(60, 72) : null;
    // ★ 两种第 5 页格式，靠 magic(+9) 区分：
    //   · 0x37('7') / 0x2D('-')  → 旧侦察版（只收不发，build_0x370_probe.py）
    //   · 0xD1                    → 诊断版（0370diag / 0370tsldiag，注入 + 全量门控快照）
    //   两者字段布局完全不同，不能混用。
    let epas = null;
    // ★ summon1：本版不写第 5 页（0x370 力矩方案已废弃），只写第 6 页 magic 0xDA。
    //   +0 = 收到 0x309 的帧数，+1 = 收到 0x3DB 的帧数，+2 = 已补发 0x3DB 的帧数。
    //   三项都在涨 = 「车 GPS 镜像成手机 GPS」这条链路通。
    //   ★ 必须放在 pg5 分支之前：本版第 5 页全 0，会被「未识别 magic」兜底成 tsldiagRaw。
    // ★ summon16：第 6 页 magic 0xDB —— 布局与 0xDA 不同，绝不能混用！
    //   与 0xDA 的差别：
    //     +8  0xDA = f8b1（0x3F8 byte1）   → 0xDB = c3fd（0x3FD 收帧数）
    //     +b  0xDA = f8b4（0x3F8 byte4）   → 0xDB = fdfd（bit0-2 = 0x3FD mux，bit3-7 = 0x3FD 回发数，饱和 31）
    //   本版实现 0x3FD mux=1 召唤 EU 解锁：清 bit19 + 置 bit47 + 重算加法校验(payload[7])。
    if (pg6 && pg6[9] === 0xDB) {
      epas = {
        kind: 'tsummon16',
        present: true,
        sum309: pg6[0],
        sum3db: pg6[1],
        sumTx: pg6[2],
        sumOk: pg6[3],
        sumFail: pg6[4],
        sumRet: pg6[5],
        sum3f8: pg6[6],       // 0x3F8 收帧数
        f8b0: pg6[7],         // 0x3F8 byte0：bit0 autopilotControlRequest，bit2:3 summonHeartbeat
        c3fd: pg6[8],         // ★ 0x3FD（UI_autopilotControl）收帧数
        f8out: pg6[0x0A],     // 0x3F8 已回发帧数
        fdmux: pg6[0x0B] & 7, // ★ 最近一次 0x3FD 的 mux（payload[0] & 7）
        fdout: pg6[0x0B] >> 3,// ★ 0x3FD 已改写并回发的帧数（饱和 31）
        raw6: Array.prototype.slice.call(pg6),
      };
    }
    if (pg6 && pg6[9] === 0xDA) {
      epas = {
        kind: 'tsummon1',
        present: true,
        sum309: pg6[0],
        sum3db: pg6[1],
        sumTx: pg6[2],      // 触发补发的次数（每次连发 3 帧）
        // ★ summon8：SEND_FN 返回的是 **mailbox 号**（0/1/2 成功，4 = 三个全满），
        //   不是错误码。旧版按「!=0 即失败」统计，把 mailbox1/2 的成功记成了失败。
        sumOk: pg6[3],      // 发送成功次数（ret 0/1/2，每次触发 +3）
        sumFail: pg6[4],    // 只有 ret==4 才计入（三 mailbox 全满）
        sumRet: pg6[5],     // 最近一次的 mailbox 号
        sum3f8: pg6[6],     // ★ 收到 0x3F8（UI_driverAssistControl）的帧数
        f8b0: pg6[7],       // ★ 0x3F8 byte0：bit0 autopilotControlRequest，bit2:3 summonHeartbeat
        f8b1: pg6[8],       // ★ 0x3F8 byte1：bit2 = autoSummonEnable（整体 bit10）
        // ★ summon15：+a = 已回发帧数（每帧都回发），+b = 原始 byte4
        //   byte4 低 6 位 = UI_summonReverseDist（DBC bit32-37）
        f8out: pg6[0x0A],
        f8b4: pg6[0x0B],
        raw6: Array.prototype.slice.call(pg6),
      };
    }
    // ★ diag12：第 6 页 magic 0xD7 = 注入成功且「实际发出去的那 8 字节」已落页。
    //   0xD6 = diag11 基线 / 门控失败（快照不落页）。两者共用第 5 页 0xD5 布局。
    const d12 = !!(pg6 && pg6[9] === 0xD7);
    // ★ diag13：第 5 页 magic 0xD8 —— 布局同 0xD5，但 pack 的 bit4:2 带真实 b8
    //   （diag10/11/12 的 PROLOGUE 只打 bit0/bit1，b8 恒 0）。
    const d13 = pg5 && pg5[9] === 0xD8;
    // ★ diag14：第 6 页 magic 0xD9 —— 布局同 0xD7，但 +8 从 injHO 换成 payload[3]（相位）
    const d14 = !!(pg6 && pg6[9] === 0xD9);
    if (pg5 && !epas) {
      if (pg5[9] === 0xD5 || pg5[9] === 0xD8) {
        // ★ 0370tsldiag11 布局（build_0370_tsldiag11.py）。
        //   第 5 页字段与 0xD4 完全一致（仅 magic +1），只把 canBus 的**错误硬编码**去掉：
        //   h370 的 r1 = 当前帧 hcan 句柄，0x08018C38/42 按 Instance==0x40006400 分流
        //   RAM370+0x0c/+0x0e 两路收帧计数 ⇒ 0x370 帧可能来自 CAN1 也可能来自 CAN2。
        //   terr/txfail 落页权已移到 DIAGFILL5（每帧必跑），门控失败时也不再是 oriP6/oriP2。
        //   第 6 页（magic 0xD6）给出两路控制器各自的 ESR/TEC/MSR/BTR 关键字段，
        //   与第 5 页的活动路计数交叉验证，判断哪一路上有帧。
        const pack = pg5[0x05];
        const esrFlg = pg5[0x08];
        epas = {
          kind: d14 ? 'tsldiag14' : (d13 ? 'tsldiag13' : (d12 ? 'tsldiag12' : 'tsldiag11')),
          present: true,
          rx370: pg5[0x00],
          tx370: pg5[0x01],
          ckOk: pg5[0x02],
          win: pg5[0x03],
          gated: pg5[0x04],
          bit7: pack & 1,
          apB4: (pack >> 1) & 1,
          apB8: d13 ? ((pack >> 2) & 0x0F) : ((pack >> 2) & 7),
          lec: pg5[0x06],
          tec: pg5[0x07],
          ewgf: esrFlg & 1,
          epvf: (esrFlg >> 1) & 1,
          boff: (esrFlg >> 2) & 1,
          inak: (esrFlg >> 3) & 1,
          slak: (esrFlg >> 4) & 1,
          terr: pg5[0x0a],
          txfail: pg5[0x0b],
          canBus: '见第 6 页 can1/can2 状态（本帧来源由两路计数判定）',
          // ★★ 同上：PROLOGUE 把 CAN 基址当指针，第5页 CAN 字段读到 Flash 常量；
          //   pack 不含 b8。两者都不可用于判读，真实状态只信第6页。
          p5canValid: false,
          b8Packed: d13,   // ★ diag13 起 b8 真实进 pack；11/12 恒 0
        };
        epas.ckBad = (epas.rx370 - epas.gated - epas.ckOk) & 0xFF;
        if (pg6 && (pg6[9] === 0xD6 || pg6[9] === 0xD7 || pg6[9] === 0xD9)) {
          // 第 6 页：两路 bxCAN 寄存器快照。
          //   ESR low  bit0 EWGF bit1 EPVF bit2 BOFF bit6:4 LEC[2:0]
          //   TEC      ESR[15:8] 发送错误计数器
          //   MSR low  bit0 INAK（初始化模式） bit1 SLAK（睡眠）
          //   BTR low  BRP[7:0]，预分频 = BRP+1
          const decCan = (base, esr, tec, msr, btr) => {
            const lec = (esr >> 4) & 7;
            const lecName = ['无错误', 'Stuff', 'Form', 'ACK Error', 'BitRec', 'BitDom', 'CRC', '软件置位'][lec];
            return {
              esr, tec, msr, btr,
              ewgf: esr & 1, epvf: (esr >> 1) & 1, boff: (esr >> 2) & 1,
              lec, lecName,
              inak: msr & 1, slak: (msr >> 1) & 1,
              brp: btr & 0x3F, prescaler: (btr & 0x3F) + 1,
            };
          };
          epas.can1 = decCan(0x40006400, pg6[0x00], pg6[0x01], pg6[0x02], pg6[0x03]);
          epas.can2 = decCan(0x40006800, pg6[0x04], pg6[0x05], pg6[0x06], pg6[0x07]);
          // BTR 静态反解（CAN_Init @0x08010814，两个调用点 0x080100CE/0x080105C8 参数相同）：
          //   str[0..1]=4 str[2]=0 str[3]=0 str[4]=0x0d str[5]=2 → BTR=0x002D0003
          //   BRP=3(预分频4) TS1=13(实际14) TS2=2(实际3) SJW=0(实际1) → 18 tq/bit
          //   ⇒ 波特率 = f_PCLK / 72；f_PCLK=36MHz → 500 kbit/s
          epas.bitrate = {
            btrStatic: 0x002D0003,
            tq: 18,
            prescalerStatic: 4,
            kbpsAt36MHz: 500,
            can1BrpRuntime: epas.can1.brp,
            can2BrpRuntime: epas.can2.brp,
            sameBrp: epas.can1.brp === epas.can2.brp,
            note: '两路 CAN_Init 参数完全相同；运行时 BRP 若与静态 3 不符说明初始化后被改写',
          };
          // ★ 活动路判定：不再假定恒为 CAN2。第 5 页没有两路收帧计数（0xD5 字段与 0xD4 一致），
          //   只能靠第 6 页两路 LEC/T EC 差异推断；明确标注为「无法单值判定」。
          epas.activeCan = '未定（固件未上两路收帧计数；见 can1/can2 LEC 差异）';
          // ★ diag12 专属：注入帧快照（0xD7）。这是盒内「CAN 分析仪」——
          //   无 CAN 分析仪时，靠这三字节确认 HO1 / counter / checksum 真的生效。
          epas.snapshot = (d12 || d14) ? {
            // d14（0xD9）：+8 = payload[3]（相位低字节）；d12（0xD7）：+8 = payload[4]（HO1）
            phase: d14 ? pg6[0x08] : null,
            phaseRaw: d14 ? ({0x2E:0x92E, 0xCA:0x8CA, 0xA2:0x8A2, 0x62:0x762}[pg6[0x08]] || null) : null,
            ho: d14 ? null : pg6[0x08],
            ho1: d14 ? null : !!(pg6[0x08] & 0x40),
            ctr: pg6[0x0A],
            ck: pg6[0x0B],
            note: d14 ? '映射自发送帧 payload[3]/[6]/[7]（BUF370+0x0e/0x11/0x12）'
                      : '映射自发送帧 payload[4]/[6]/[7]（BUF370+0x0f/0x11/0x12）',
          } : null;
          epas.raw6 = Array.prototype.slice.call(pg6);
        }
      } else if (pg5[9] === 0xD4) {
        // ★ 0370tsldiag10 布局（build_0370_tsldiag10.py）—— CAN 硬件状态上页。
        // 起因：2026-12-07 07:34 实测（110 条 tsldiag9），
        //   txfail 全程 0（TX 通路健康，帧 100% 进了 mailbox），
        //   但纯注入期连续 5 条 Δtx≈200/2s 而 **Δwin 恒 0** → 自帧仍未回环。
        //   txfail 统计的是 TX 核心返回 4（三 mailbox 全忙）—— 那是**软件层**判据；
        //   「总线无 ACK」是**硬件层**错误，由 CAN_TSR.TERRn / CAN_ESR.LEC / CAN_ESR.TEC
        //   记录，txfail 完全不计。所以这三个寄存器是当时唯一的判据缺口。
        //
        // 本版搬上页的 bxCAN 寄存器（偏移已逐条反汇编核实，h370 的 r5=句柄、[r5]=Instance）：
        //   CAN_MSR +0x04  bit0 INAK（初始化模式） bit1 SLAK（睡眠）
        //   CAN_TSR +0x08  bit3 TERR0（发送错误）
        //   CAN_ESR +0x18  bit0 EWGF bit1 EPVF bit2 BOFF
        //                  bit6:4 LEC[2:0] bit15:8 TEC[7:0] bit23:16 REC[7:0]
        //
        // ★ CAN_ESR.LEC 判读（本版核心）：
        //     000 无错误  001 Stuff  010 Form
        //     **011 ACK Error —— 没有任何节点应答这一帧**（帧从未出现在总线上）
        //     100 BitRec  101 BitDom  110 CRC  111 软件置位
        //   CAN 无 ACK 的帧不会重传，控制器直接放弃 → tx370 早已 +1（mailbox 收下）。
        //
        // 牺牲：oriP4 / oriP6（诊断价值已榨干，eacStatus 实测全程非 0x40）、
        //       apB8（与 apB4 表达同一件事「AP 接管过没有」）、
        //       REC（12 B 已满）、TERR1/TERR2（只查 TERR0 省 12 B 空间）。
        const pack = pg5[0x05];
        const esrFlg = pg5[0x08];
        epas = {
          kind: 'tsldiag10',
          present: true,
          rx370: pg5[0x00],
          tx370: pg5[0x01],              //   真正进了 mailbox 的帧数
          ckOk: pg5[0x02],
          win: pg5[0x03],
          gated: pg5[0x04],
          bit7: pack & 1,                // ★pack bit0：总开关
          apB4: (pack >> 1) & 1,         // ★pack bit1：AP 接管标志
          apB8: (pack >> 2) & 7,         // ★pack bit4:2：apB8 实时值
          lec: pg5[0x06],                // ★CAN_ESR.LEC[2:0]，011 = ACK Error
          tec: pg5[0x07],                // ★CAN_ESR.TEC[7:0] 发送错误计数器
          ewgf: esrFlg & 1,              // ★错误警告标志
          epvf: (esrFlg >> 1) & 1,       // ★错误被动标志
          boff: (esrFlg >> 2) & 1,       // ★总线关闭
          inak: (esrFlg >> 3) & 1,       // ★CAN_MSR.INAK 初始化模式
          slak: (esrFlg >> 4) & 1,       // ★CAN_MSR.SLAK 睡眠模式
          terr: pg5[0x0a],               // ★新增：CAN_TSR.TERR0 置位次数
          txfail: pg5[0x0b],             //   TX 核心返回 4 的次数（软件层）
          canBus: 'CAN2（hcan->Instance = 0x40006800）',
          // ★★ 2026-12-07 18:30 反汇编确证：diag10/11/12 的 PROLOGUE 第5页 CAN 字段全部作废。
          //   PROLOGUE @0x08016ACA 是 `ldr r1,[r5]` 再 `ldr r3,[r1,#0x18]`，
          //   而 r5 = CAN 基址（不是 hcan 句柄）→ [r5] 取到 MCR(≈0x10000)，
          //   再把它当指针读 0x00010018（Flash 别名区最后一个字）→ 恒定常量。
          //   实测 169/170 条 lec=4 / tec=240 / esrFlg=0x0F，与第6页直读的 0/0/0 冲突。
          //   pack 只打包 bit0(bit7开关)+bit1(apB4)，**b8 从未写入** → 前端恒解析为 0。
          //   所以本版起：第5页 CAN 状态与 apB8 一律不可用于判读，只看第6页（diag11/12）。
          p5canValid: false,
          b8Packed: false,
        };
        epas.ckBad = (epas.rx370 - epas.gated - epas.ckOk) & 0xFF;
      } else if (pg5[9] === 0xD3) {
        // ★ 0370tsldiag9 布局（build_0370_tsldiag9.py）。
        // 起因：2026-12-06 22:15 实测，AP 接管 12 秒内注入 1202 帧，
        //       但自帧回环 Δwin = 0 —— 盒子并联在总线上，自己发的帧一张都没收回。
        //       而 h370 的 tx370 是在 `blx 0x0801772D` **之前**自增、
        //       返回值 r0 被完全丢弃（0x08018DA4 只看 primask），
        //       TX 核心无空闲 mailbox 时返回 4，计数照涨。
        //       → tx370 统计的是「尝试」，不是「成功发出」。
        //
        // 本版修法（两段新代码，都落在包 #179/#180/#213/#214，末包 #215 未碰）：
        //   PROLOGUE @ 0x08016ABE  每个 0x370 帧都跑（rx370++ 之前、门控之前）
        //     · magic 0xD2 → 0xD3
        //     · txfail 独立 RAM 字节 0x200050B3 → 搬到页 +0x0b
        //     · apB8 改为**本次上电以来的最大值**（存 0x200050B4，再覆写页 +6）
        //       —— max 必须存独立 RAM：DIAGFILL5 每帧先把实时值写进 +6，
        //          若从页上读旧值取 max 等于 max(实时,实时)=实时，永远累积不起来。
        //   TXNEW @ 0x08016B2A   先调 TX，检查返回值再分流计数
        //     · r0 == 4      → txfail++
        //     · r0 ∈ {0,1,2} → tx370++
        //
        // 牺牲的字段：oriP2（原帧 payload[2]）。139 条实测 eacErrorCode 全程为 0，
        // 且窗口判定已由 win 计数覆盖，诊断价值最低。
        epas = {
          kind: 'tsldiag9',
          present: true,
          rx370: pg5[0x00],
          tx370: pg5[0x01],              // ★语义已修正：真正进了 mailbox 的帧数
          ckOk: pg5[0x02],
          win: pg5[0x03],
          gated: pg5[0x04],
          apB4: pg5[0x05],
          apB8: pg5[0x06],               // ★本次上电以来的最大值，复位前不回落
          bit7: pg5[0x07],
          oriP4: pg5[0x08],               //   原帧 payload[4]
          oriP6: pg5[0x0a],               //   原帧 payload[6]
          txfail: pg5[0x0b],              // ★新增：TX 核心返回 4（无空闲 mailbox）的次数
          canBus: 'CAN2 句柄（hcan->Instance ≠ 0x40006400）',
        };
        epas.ckBad = (epas.rx370 - epas.gated - epas.ckOk) & 0xFF;
      } else if (pg5[9] === 0xD2) {
        // ★ 0370tsldiag5 布局（build_0370_tsldiag5.py）。
        // 为了摆脱 SWD，删掉三个已确认无诊断价值的字段，换进「原帧 payload」：
        //   rxCan1 恒 0（h370 的判据是 hcan->Instance != 0x40006400 才算 CAN2，
        //              只能证明走的是 CAN2 句柄，**不能**反推物理接的是 13/14 脚）
        //   rxCan2 ≡ rx370（同一条总线的同一计数）
        //   ckbad  = (rx370 − gated − ckok) mod 256，可无损还原
        // 换来的三个字节决定两个尚未验证的假设：
        //   oriP4 bit7:6 = handsOnLevel（我们只置了 bit6，若该字段 2 bit 则只是 level 1）
        //   oriP6 bit7:5 = eacStatus  （TSL9 只在 ==0x40 时注入，我们完全没有这道门控）
        //   oriP2 bit7:4 = eacErrorCode（h370 会保留它，若非零可能是 DAS 拒帧原因）
        epas = {
          kind: 'tsldiag5',
          present: true,
          rx370: pg5[0x00],
          tx370: pg5[0x01],
          ckOk: pg5[0x02],
          win: pg5[0x03],
          gated: pg5[0x04],
          apB4: pg5[0x05],
          apB8: pg5[0x06],
          bit7: pg5[0x07],
          oriP4: pg5[0x08],               // ★ 原帧 payload[4]
          oriP6: pg5[0x0a],               // ★ 原帧 payload[6]
          oriP2: pg5[0x0b],               //   原帧 payload[2]
          canBus: 'CAN2 句柄（hcan->Instance ≠ 0x40006400）',
        };
        epas.ckBad = (epas.rx370 - epas.gated - epas.ckOk) & 0xFF;
      } else if (pg5[9] === 0xD1) {
        // 诊断版布局。★ 两种变体靠 +0x07 区分：
        //   0370diag    +0x07 = dlc   +0x08 = ck_ok  +0x0a = hol   +0x0b = counter
        //   0370tsldiag +0x07 = ckok  +0x08 = ckbad  +0x0a = win   +0x0b = gated
        // 判据：tsldiag 的 +0x0b（gated）在收到帧后会涨，diag 的 +0x0b（counter）恒 ≤ 0x0F。
        // 这里用「固件 id 提示」优先，缺省按 diag 解析（老行为不变）。
        const isTsl = (typeof fwIdHint === 'string') && /_0370tsl/.test(fwIdHint);
        epas = {
          kind: isTsl ? 'tsldiag' : 'diag',
          present: pg5[9] === 0xD1,        // false = 从未收到 0x370
          rx370: pg5[0],                   // 收帧计数（门控前 +1）
          rxCan1: pg5[1],                  // 来自 CAN1（实测恒 0）
          rxCan2: pg5[2],                  // 来自 CAN2（★ 实测 0x370 走这一路，正常）
          tx370: pg5[3],                   // 注入计数
          bit7: pg5[4],                    // 门控 1：flags bit7 开关
          apB4: pg5[5],                    // 门控 2：ctx+0xb4（AP 接管）
          apB8: pg5[6],                    // 门控 3：ctx+0xb8（DAS 状态）
        };
        if (isTsl) {
          // TSL9 方案诊断（build_0370_tsldiag.py §第 5 页布局）
          epas.ckOk = pg5[7];              // 收帧 checksum 通过数 ★ B 类判据
          epas.ckBad = pg5[8];             // 收帧 checksum 不符数
          epas.win = pg5[0x0a];            // 原扭矩在窗口外（含自帧）★ E 类判据
          epas.gated = pg5[0x0b];          // 开关/AP 门控未过 ★ C/D 类判据
        } else {
          epas.dlc = pg5[7];               // 最后一帧 DLC（应恒 8）
          epas.ckOk = pg5[8];              // checksum 自检命中（+0x73 常量验证）
          epas.hol = pg5[0x0a];            // payload[4]（handsOnLevel 在 bit7:6）
          epas.counter = pg5[0x0b] & 0x0F; // payload[6] 低 4 位
        }
      } else if (pg5[9] === 0x37 || pg5[9] === 0x2D) {
        epas = {
          kind: 'sniff',
          // ★ all5 起：DMS 计数搬到第 5 页 pg5[0]=HIT / pg5[1]=CLR。
          //   走状态页比走 D1 帧可靠 —— 状态页每 2 秒必读，D1 是固件主动推。
          pg5dms: { hit: pg5[0], clr: pg5[1] },
          present: pg5[9] === 0x37,        // '7' 收到过 / '-' 没收到
          cnt: (pg5[0] | (pg5[1] << 8)) & 0xFFFF,
          counter: pg5[2] & 0x0F,
          status: pg5[3] & 0xFF,
          torqueHi: pg5[4],
          torqueLo: pg5[5],
          ckOk: pg5[6],
          dlc: pg5[7],
          hol: pg5[8],
        };
      } else {
        // ★ 未识别的 magic：绝不隐藏面板。
        //   隐藏面板会让「固件刷错版本 / 前端被缓存 / 第 5 页未写入」三种完全不同
        //   的故障都表现为「什么都没有」，反而掩盖真因。这里构造一个全 0 的
        //   占位对象并把 12 字节原样带出去，前端直接打 hexdump。
        epas = {
          kind: 'tsldiagRaw',
          present: false,
          magic: pg5[9],
          rx370: 0, tx370: 0, ckOk: 0, ckBad: 0, win: 0, gated: 0,
          apB4: 0, apB8: 0, bit7: 0,
          rxCan1: 0, rxCan2: 0,
          canBus: '未知（magic 未识别）',
        };
      }
      // ★ 无条件附上原始 12 字节：任何 magic 分支都能看到第 5 页真值。
      epas.raw = Array.prototype.slice.call(pg5);
    }
    // ★ 2026-12-12：page6 magic 0xDA/0xDB 分支会先设好 epas，
    //   旧代码把 pg5dms / raw 关在 `if (pg5 && !epas)` 里面，
    //   于是 all4/all5/all6 同时有「第5页 DMS 计数」和「第6页召唤遥测」时，
    //   第5页整段被跳过 —— 设备日志空白、上报 pg5 为空。
    //   这里补回来：只要第5页还是旧侦察布局，就照常附带，与 page6 分支无关。
    if (epas && pg5 && (pg5[9] === 0x37 || pg5[9] === 0x2D)) {
      if (!epas.pg5dms) epas.pg5dms = { hit: pg5[0], clr: pg5[1] };
      if (!epas.raw) epas.raw = Array.prototype.slice.call(pg5);
    }
    // ★ 无条件把第 6 页 12 字节带出去（任何 kind、任何 magic）。
    //   教训：summon1/2 只写第 6 页，前端的 sniff 分支原来不上报 raw6，
    //   结果「第 6 页有没有 0xDA」这件事在日志里根本看不见 ——
    //   白丢了一次现场数据。以后 page6 一律原样带出。
    if (epas && !epas.raw6 && pg6) {
      epas.raw6 = Array.prototype.slice.call(pg6);
      epas.pg6Magic = pg6[9];
    }
    return {
      ok: true, bigEndian: big,
      flags: p[4], flagsBits: bits(p[4], Object.entries(FLAG).map(([k, v]) => [k, v])),
      diag: p[5], diagBits: bits(p[5], DIAG1),
      diag2: p[6], diag2Bits: bits(p[6], DIAG2),
      // 1.1.49 官方镜像：reserved(p[7]) 承载高级能力位
      reserved: p[7],
      ext331Cap: !!(p[7] & 0x80),
      extAblinkerOn: !!(p[7] & 0x10),
      extSummonRangeOn: !!(p[7] & 0x04),
      ckGood: u16(8), can3fdBus: u16(10),
      fltCan1Slot2: u16(12), fltCan1Slot3: u16(14),
      fltCan2Slot2: u16(16), fltCan2Slot3: u16(18),
      inj293: u32(20), inj3fdSet: u32(24), inj3fdClear: u32(28),
      txFail: u32(32), cnt293Can1: u32(36), cnt293Can2: u32(40), cnt3fdCan1: u32(44),
      epas,
    };
  }

  // ── 版本串 ───────────────────────────────────────────────────────────
  function isVrVersion(v) {
    if (!v) return false;
    const body = String(v).replace(/^MCU_V/, '').split('_')[0].toUpperCase();
    return /R3B|R3C|R3D|R4/.test(body);
  }
  function isVr4Version(v) {
    if (!v) return false;
    return String(v).replace(/^MCU_V/, '').split('_')[0].toUpperCase().indexOf('R4') >= 0;
  }

  // ── 固件版本比较与「新版通信协议」判定 ─────────────────────────────────
  // 版本串形如 MCU_V1.1.49_261105：取最后一段按 2 位一组解析成数字数组再逐段比大小。
  // 新版固件（2026-11-30 起）要求 mcuVersion >= MCU_V0.1.17_250422 才算带授权握手；
  // 更老的固件没有 authCap，网页应提示「先升级固件」。
  const MIN_NEW_PROTO_VERSION = 'MCU_V0.1.17_250422';
  function decomposeVersion(v) {
    const tail = String(v || '').split('_').pop() || '';
    const out = [];
    for (let i = 0; i < tail.length; i += 2) out.push(Number(tail.substring(i, i + 2)));
    return out.length ? out : [0];
  }
  /** a >= b 返回 true */
  function compareVersion(a, b) {
    if (a === b) return true;
    const t = decomposeVersion(a), n = decomposeVersion(b);
    for (let i = 0; i < n.length; i++) {
      const x = Number(t[i]) || 0, y = Number(n[i]) || 0;
      if (x !== y) return x > y;
    }
    return true;
  }
  function isNewDialProtocol(opts) {
    opts = opts || {};
    const dv = opts.dashboardOtaVersion || '';
    // 表盘 OTA 串里若既不是 HANCN 也不是 HUARN，视为老版表盘协议
    if (dv && dv.indexOf('HANCN') < 0 && dv.indexOf('HUARN') < 0) return false;
    return compareVersion(opts.mcuVersion || '', MIN_NEW_PROTO_VERSION);
  }

  const hex = (arr) => Array.prototype.map.call(arr, (b) => (b & 0xFF).toString(16).padStart(2, '0')).join(' ');

  return {
    UUID, CMD_BOX, CMD_OTA, CMD_DIAL, FW_TYPE, FLAG, FLAG_ALL,
    SW_IMAGE_LEN, SW_PAGE_LEN, SW_PAGE_DATA, SW_PAGES, SW_MAGIC, SW_PAGE_MASK,
    SW_EXT, SW_FLAG_AB_STALKLESS,
    AUTH_PROTO_VER, AUTH_TYPE_UID, AUTH_TYPE_CHUNK, AUTH_TYPE_COMMIT, SW_CAP_AUTH, SW_CAP_LICENSED,
    MIN_NEW_PROTO_VERSION,
    beBytes, buildFrame, parseFrame, FrameSplitter,
    crc32Official, crcStep, CRC_TABLE,
    otaInfoFrame, otaDataFrame, otaVersionFrame, otaResultFrame, otaResultMeaning,
    swSetFrame, swSetFrameExt, swQueryFrame, swProbeFrame, swProbeRearmFrame,
    swCovertSaveFrame, swCovertQueryFrame,
    swBuildAuthUidFrame, swBuildAuthChunkFrame, swBuildAuthCommitFrame, swDecodeAuthReply,
    decodePage, imageFromPages, decodeStatus,
    decomposeVersion, compareVersion, isNewDialProtocol,
    isVrVersion, isVr4Version, hex,
  };
}));