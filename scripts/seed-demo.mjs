#!/usr/bin/env node
/**
 * Seed the Meridian demo database. The server must have created the schema once
 * (starting it with `pnpm demo` handles that automatically).
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const FORMATS = [
  {
    key: 'best-mp4',
    label: '最佳画质 · 优先 MP4',
    detail: '自动匹配最佳视频与音频并合并',
    selector: 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b',
    mergeExt: 'mp4',
    ext: 'mp4',
    kind: 'video',
    height: null,
    fps: null,
    filesize: null,
    needsMerge: true,
  },
  {
    key: 'best',
    label: '最佳画质 · 原始封装',
    detail: '不限定封装，保留源站最佳组合',
    selector: 'bv*+ba/b',
    mergeExt: null,
    ext: null,
    kind: 'video',
    height: null,
    fps: null,
    filesize: null,
    needsMerge: true,
  },
  {
    key: 'best-audio',
    label: '仅音频 · 最佳',
    detail: '只保存音频流，不进行转码',
    selector: 'ba[ext=m4a]/ba/b',
    mergeExt: null,
    ext: null,
    kind: 'audio',
    height: null,
    fps: null,
    filesize: null,
    needsMerge: false,
  },
  {
    key: 'format-3',
    label: '1080p60 · MP4',
    detail: 'H.264 + AAC · 仅视频，自动配音频 · 约 168.0 MB',
    selector: '299+ba/b',
    mergeExt: null,
    ext: 'mp4',
    kind: 'video',
    height: 1080,
    fps: 60,
    filesize: 176_160_768,
    needsMerge: true,
  },
  {
    key: 'format-4',
    label: '1080p · MP4',
    detail: 'H.264 + AAC · 约 112.4 MB',
    selector: '137+140/b',
    mergeExt: null,
    ext: 'mp4',
    kind: 'video',
    height: 1080,
    fps: 30,
    filesize: 117_860_000,
    needsMerge: true,
  },
  {
    key: 'format-5',
    label: '720p · MP4',
    detail: 'H.264 + AAC · 约 52.8 MB',
    selector: '136+140/b',
    mergeExt: null,
    ext: 'mp4',
    kind: 'video',
    height: 720,
    fps: 30,
    filesize: 55_360_000,
    needsMerge: false,
  },
];

function makeInfo({ title, uploader, extractor, sourceId, cover, duration, uploadDate, viewCount, description, url }) {
  return {
    title,
    uploader,
    extractor,
    sourceId,
    thumbnailUrl: `/demo/covers/${cover}`,
    durationSecs: duration,
    uploadDate,
    viewCount,
    description,
    isLive: false,
    webpageUrl: url,
    formats: FORMATS,
    suggestedStem: `${uploader} - ${title} [${sourceId}]`,
  };
}

function insertRow(db, table, data) {
  const keys = Object.keys(data);
  const sql = `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  const values = keys.map((key) => (data[key] === undefined ? null : data[key]));
  db.prepare(sql).run(...values);
}

function fileKey(rel) {
  return rel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
}

export function seedDemo({ dbPath, rootDir }) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`演示数据库不存在：${dbPath}。请先启动一次服务以创建数据库结构。`);
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 8000');
  const now = Date.now();
  const checkedFile = (rel) => {
    const absolute = path.join(rootDir, rel);
    if (!fs.existsSync(absolute)) throw new Error(`演示文件不存在：${absolute}`);
    return { rel, size: fs.statSync(absolute).size };
  };

  const doneFile1 = checkedFile('Downloads/林间放映室 - 秋日旷野：风穿过金色草甸 [field01].mp4');
  const doneFile2 = checkedFile('Downloads/阳台植物志 - 多肉花园的晨间照料 [succulent02].mp4');
  const brokenFile = checkedFile('Downloads/城市漫游者 - 城市仰望：建筑与光的几何｜摩天楼延时 [tower03].mp4');

  const videos = [
    {
      id: 1,
      extractor: 'bilibili',
      source_id: 'field01',
      title: '秋日旷野：风穿过金色草甸',
      uploader: '林间放映室',
      duration_secs: 548,
      upload_date: '20261024',
      view_count: 186000,
      description: '沿着金色草甸走到风里。夕阳把整条小路染成蜂蜜色，远处的草浪一层接着一层。没有旁白，只有风和脚步。',
      webpage_url: 'https://www.bilibili.com/video/BV1demoField01',
      thumbnail_url: '/demo/covers/cover-01.jpg',
      formats_count: 22,
      parsed_count: 2,
      firstSeen: now - 8 * DAY,
      lastParsed: now - 2 * DAY,
    },
    {
      id: 2,
      extractor: 'youtube',
      source_id: 'succulent02',
      title: '多肉花园的晨间照料',
      uploader: '阳台植物志',
      duration_secs: 386,
      upload_date: '20261012',
      view_count: 92000,
      description: '给阳台上的多肉浇水、修叶、换盆。记录一个安静的早晨，也分享几个不容易踩坑的养护细节。',
      webpage_url: 'https://www.youtube.com/watch?v=demoSucculent02',
      thumbnail_url: '/demo/covers/cover-02.jpg',
      formats_count: 18,
      parsed_count: 1,
      firstSeen: now - 6 * DAY,
      lastParsed: now - 5 * DAY,
    },
    {
      id: 3,
      extractor: 'youtube',
      source_id: 'tower03',
      title: '城市仰望：建筑与光的几何｜摩天楼延时',
      uploader: '城市漫游者',
      duration_secs: 1852,
      upload_date: '20261030',
      view_count: 412000,
      description: '站在城市中央抬头，玻璃、钢架与天空拼成另一种秩序。8K 延时摄影记录一天里光线穿过建筑缝隙的样子。',
      webpage_url: 'https://www.youtube.com/watch?v=demoTower03',
      thumbnail_url: '/demo/covers/cover-04.jpg',
      formats_count: 25,
      parsed_count: 1,
      firstSeen: now - 3 * DAY,
      lastParsed: now - 3 * DAY,
    },
    {
      id: 4,
      extractor: 'youtube',
      source_id: 'toast04',
      title: '轻食日记：牛油果吐司与冰美式',
      uploader: '日常研究所',
      duration_secs: 284,
      upload_date: '20261108',
      view_count: 36400,
      description: '周末的简单早午餐。烤到微脆的酸面包、绵密的牛油果和一杯冰美式，把节奏放慢一点。',
      webpage_url: 'https://www.youtube.com/watch?v=demoToast04',
      thumbnail_url: '/demo/covers/cover-03.jpg',
      formats_count: 15,
      parsed_count: 2,
      firstSeen: now - 4 * DAY,
      lastParsed: now - 4 * DAY,
    },
    {
      id: 5,
      extractor: 'bilibili',
      source_id: 'forest05',
      title: '晨雾中的森林公路',
      uploader: '山川放映室',
      duration_secs: 736,
      upload_date: '20261105',
      view_count: 228000,
      description: '清晨六点从山脚出发，公路在雾气里向前延伸。两侧的冷杉若隐若现，像驶入一幅慢慢展开的水墨画。',
      webpage_url: 'https://www.bilibili.com/video/BV1demoForest05',
      thumbnail_url: '/demo/covers/cover-06.jpg',
      formats_count: 20,
      parsed_count: 3,
      firstSeen: now - 7 * DAY,
      lastParsed: now - 1 * DAY,
    },
    {
      id: 6,
      extractor: 'vimeo',
      source_id: 'tide06',
      title: '灯塔与潮汐｜海岸慢直播回放',
      uploader: '远方频道',
      duration_secs: 1240,
      upload_date: '20261101',
      view_count: 52000,
      description: '把镜头固定在礁石旁，听海浪一遍遍涌来又退去。远处红白相间的灯塔，是这条海岸线最安静的坐标。',
      webpage_url: 'https://vimeo.com/demoTide06',
      thumbnail_url: '/demo/covers/cover-05.jpg',
      formats_count: 12,
      parsed_count: 1,
      firstSeen: now - 9 * DAY,
      lastParsed: now - 6 * DAY,
    },
  ];

  const readyA = makeInfo({
    title: '晨雾山谷里的第一缕光｜4K 自然纪录',
    uploader: '山川放映室',
    extractor: 'bilibili',
    sourceId: 'valley01',
    cover: 'cover-06.jpg',
    duration: 682,
    uploadDate: '20261112',
    viewCount: 128000,
    description:
      '天还没完全亮，雾气在杉林之间缓慢流动。沿着木栈道走到观景台，第一缕阳光越过山脊，整片山谷像被轻轻点亮。',
    url: 'https://www.bilibili.com/video/BV1demoValley01',
  });
  const readyB = makeInfo({
    title: '一人食：夏日彩色能量碗',
    uploader: '日常研究所',
    extractor: 'youtube',
    sourceId: 'bowl02',
    cover: 'cover-03.jpg',
    duration: 426,
    uploadDate: '20261106',
    viewCount: 43210,
    description: '把当季蔬果切成喜欢的形状，淋上柠檬油醋汁。没有复杂的步骤，只有清脆的颜色和刚刚好的饱腹感。',
    url: 'https://www.youtube.com/watch?v=demoBowl02',
  });
  const readyC = makeInfo({
    title: '海岸线：灯塔与海风',
    uploader: '远方频道',
    extractor: 'vimeo',
    sourceId: 'lighthouse03',
    cover: 'cover-05.jpg',
    duration: 318,
    uploadDate: '20261029',
    viewCount: 87000,
    description: '沿着草坡走向悬崖尽头，红白相间的灯塔安静地立在浅蓝色的海面旁。风很大，海浪一遍遍拍打礁石。',
    url: 'https://vimeo.com/demoLighthouse03',
  });

  const historyInfo = (video) =>
    makeInfo({
      title: video.title,
      uploader: video.uploader,
      extractor: video.extractor,
      sourceId: video.source_id,
      cover: video.thumbnail_url.split('/').pop(),
      duration: video.duration_secs,
      uploadDate: video.upload_date,
      viewCount: video.view_count,
      description: video.description,
      url: video.webpage_url,
    });

  const baseTask = {
    parse_id: null,
    video_id: null,
    uploader: null,
    thumbnail_url: null,
    duration_secs: null,
    format_key: 'best-mp4',
    format_label: '最佳画质 · 优先 MP4',
    format_selector: 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b',
    merge_ext: 'mp4',
    download_dir: 'Downloads',
    error: null,
    downloaded_bytes: 0,
    total_bytes: null,
    speed_bps: null,
    eta_secs: null,
    fragment_threads: 4,
    page_url: null,
    file_name: null,
    file_rel: null,
    file_size: null,
    started_at: null,
    created_at: now,
    updated_at: now,
    finished_at: null,
    archived_at: null,
  };

  const makeHistoryTask = (video, overrides) => ({
    ...baseTask,
    id: `dl_demo_${video.source_id}`,
    parse_id: `par_hist_${video.source_id}`,
    video_id: video.id,
    url: video.webpage_url,
    title: video.title,
    uploader: video.uploader,
    extractor: video.extractor,
    source_id: video.source_id,
    thumbnail_url: video.thumbnail_url,
    duration_secs: video.duration_secs,
    output_stem: `${video.uploader} - ${video.title} [${video.source_id}]`,
    page_url: video.webpage_url,
    ...overrides,
  });

  const doneAt1 = now - 2 * DAY;
  const doneAt2 = now - (2 * HOUR + 16 * 60_000);
  const failedAt = now - (4 * HOUR + 5 * 60_000);
  const done1 = makeHistoryTask(videos[0], {
    status: 'done',
    downloaded_bytes: doneFile1.size,
    total_bytes: doneFile1.size,
    file_name: path.basename(doneFile1.rel),
    file_rel: doneFile1.rel,
    file_size: doneFile1.size,
    created_at: doneAt1 - 4 * 60_000,
    started_at: doneAt1 - 3 * 60_000,
    updated_at: doneAt1,
    finished_at: doneAt1,
    archived_at: doneAt1,
  });
  const done2 = makeHistoryTask(videos[1], {
    status: 'done',
    downloaded_bytes: doneFile2.size,
    total_bytes: doneFile2.size,
    file_name: path.basename(doneFile2.rel),
    file_rel: doneFile2.rel,
    file_size: doneFile2.size,
    created_at: doneAt2 - 3 * 60_000,
    started_at: doneAt2 - 2 * 60_000,
    updated_at: doneAt2,
    finished_at: doneAt2,
    archived_at: doneAt2,
  });
  const failed = makeHistoryTask(videos[2], {
    status: 'error',
    error: '下载文件不完整：实际可读媒体约 1446.4 秒（24:06），解析时长 1852.0 秒，缺少约 405.6 秒',
    downloaded_bytes: brokenFile.size,
    total_bytes: brokenFile.size,
    file_name: path.basename(brokenFile.rel),
    file_rel: brokenFile.rel,
    file_size: brokenFile.size,
    created_at: failedAt - 22 * 60_000,
    started_at: failedAt - 20 * 60_000,
    updated_at: failedAt,
    finished_at: failedAt,
    archived_at: failedAt,
  });
  const historyTasks = [done1, done2, failed];

  const activeParse = (id, seq, info, createdOffset, finishedOffset) => ({
    id,
    url: info.webpageUrl,
    status: 'ready',
    error: null,
    video_id: null,
    info_json: JSON.stringify(info),
    queue_seq: seq,
    created_at: now - createdOffset,
    started_at: now - createdOffset + 900,
    finished_at: now - finishedOffset,
    updated_at: now - finishedOffset,
    archived_at: null,
    download_job_id: null,
  });

  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec('DELETE FROM download_history');
    db.exec('DELETE FROM download_jobs');
    db.exec('DELETE FROM parse_items');
    db.exec('DELETE FROM file_tags');
    db.exec('DELETE FROM video_tags');
    db.exec('DELETE FROM file_links');
    db.exec('DELETE FROM tags');
    db.exec('DELETE FROM videos');
    try {
      db.exec("DELETE FROM sqlite_sequence WHERE name IN ('videos', 'tags')");
    } catch {
      // sqlite_sequence does not exist until the first AUTOINCREMENT insert.
    }

    for (const video of videos) {
      insertRow(db, 'videos', {
        id: video.id,
        extractor: video.extractor,
        source_id: video.source_id,
        title: video.title,
        uploader: video.uploader,
        duration_secs: video.duration_secs,
        upload_date: video.upload_date,
        view_count: video.view_count,
        description: video.description,
        webpage_url: video.webpage_url,
        thumbnail_url: video.thumbnail_url,
        is_live: 0,
        formats_count: video.formats_count,
        metadata_json: JSON.stringify({
          id: video.source_id,
          extractor_key: video.extractor,
          title: video.title,
          uploader: video.uploader,
          duration: video.duration_secs,
          upload_date: video.upload_date,
          view_count: video.view_count,
          description: video.description,
          webpage_url: video.webpage_url,
          thumbnail: video.thumbnail_url,
          formats: [
            { format_id: '299', ext: 'mp4', height: 1080, vcodec: 'avc1', acodec: 'none' },
            { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a' },
            { format_id: '137', ext: 'mp4', height: 1080, vcodec: 'avc1', acodec: 'none' },
          ],
        }),
        first_seen_at: video.firstSeen,
        last_parsed_at: video.lastParsed,
        parsed_count: video.parsed_count,
      });
    }

    insertRow(db, 'parse_items', activeParse('par_demo_valley', 1, readyA, 70_000, 62_000));
    insertRow(db, 'parse_items', activeParse('par_demo_bowl', 2, readyB, 61_000, 55_000));
    insertRow(db, 'parse_items', activeParse('par_demo_lighthouse', 3, readyC, 54_000, 47_000));
    insertRow(db, 'parse_items', {
      id: 'par_demo_error',
      url: 'https://example.com/unsupported/demo',
      status: 'error',
      error: 'ERROR: Unsupported URL: https://example.com/unsupported/demo',
      video_id: null,
      info_json: null,
      queue_seq: 9,
      created_at: now - 35 * 60_000,
      started_at: now - 35 * 60_000 + 500,
      finished_at: now - 34 * 60_000,
      updated_at: now - 34 * 60_000,
      archived_at: null,
      download_job_id: null,
    });

    for (const [index, task] of historyTasks.entries()) {
      insertRow(db, 'download_history', task);
      const video = videos[index];
      const info = historyInfo(video);
      insertRow(db, 'parse_items', {
        id: task.parse_id,
        url: task.url,
        status: 'ready',
        error: null,
        video_id: video.id,
        info_json: JSON.stringify(info),
        queue_seq: 4 + index,
        created_at: task.created_at - 50_000,
        started_at: task.created_at - 45_000,
        finished_at: task.created_at - 40_000,
        updated_at: task.archived_at,
        archived_at: task.archived_at,
        download_job_id: task.id,
      });
    }

    const tags = [
      { id: 1, name: '旅行', key: '旅行', color: '#0A84FF' },
      { id: 2, name: '风景', key: '风景', color: '#30B0C7' },
      { id: 3, name: '植物', key: '植物', color: '#248A3D' },
      { id: 4, name: '城市', key: '城市', color: '#FF9F0A' },
      { id: 5, name: '建筑', key: '建筑', color: '#5E5CE6' },
      { id: 6, name: '壁纸', key: '壁纸', color: '#BF5AF2' },
      { id: 7, name: '收藏', key: '收藏', color: '#FF9F0A' },
      { id: 8, name: '指南', key: '指南', color: '#30B0C7' },
    ];
    for (const tag of tags) {
      insertRow(db, 'tags', { ...tag, created_at: now - 10 * DAY });
    }

    const tagLinks = [
      ['视频/秋日旷野.mp4', [1, 2]],
      ['视频/多肉花园.mp4', [3]],
      ['视频/城市仰望.mp4', [4, 5]],
      ['图片/金色草甸.jpg', [1, 6]],
      ['文档/Meridian 使用指南.md', [7, 8]],
      ['文档/旅行清单.txt', [7]],
      [doneFile1.rel, [2, 7]],
      [doneFile2.rel, [3]],
    ];
    for (const [rel, tagIds] of tagLinks) {
      for (const tagId of tagIds) {
        insertRow(db, 'file_tags', {
          file_key: fileKey(rel),
          tag_id: tagId,
          file_rel: rel,
          created_at: now - 3 * DAY,
        });
      }
    }

    for (const [task, video] of [
      [done1, videos[0]],
      [done2, videos[1]],
    ]) {
      insertRow(db, 'file_links', {
        file_key: fileKey(task.file_rel),
        video_id: video.id,
        file_rel: task.file_rel,
        created_at: task.finished_at,
      });
    }

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.close();
    throw error;
  }
  db.close();
  return {
    videos: videos.length,
    readyParses: 3,
    historyDownloads: 3,
    tags: 8,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rootDir = path.resolve(process.argv[2] ?? path.join(REPO, 'Meridian Space'));
  const dbPath = path.resolve(process.argv[3] ?? path.join(REPO, '.dev', 'demo', 'data', 'meridian.sqlite'));
  const result = seedDemo({ dbPath, rootDir });
  console.log(`Demo data seeded: ${JSON.stringify(result)}`);
}

