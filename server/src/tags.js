import { keywordsFromText } from './text.js';

const MAX_TAGS = 100;

const normalize = (value) => value.trim().replace(/\s+/g, ' ');
const tagId = (value) => normalize(value).toLowerCase();
const tagLabel = (value) => normalize(value).replace(/\b\p{L}/gu, (letter) => letter.toUpperCase());

export function generateTags(videos) {
  const counts = new Map();
  for (const video of videos) {
    const videoTags = new Set();
    const add = (value) => {
      const name = normalize(value);
      const id = tagId(name);
      if (id.length >= 3) videoTags.add(id);
    };

    if (video.channel_title) add(video.channel_title);
    const words = keywordsFromText(video.title);
    for (let size = 1; size <= 3; size++) {
      for (let start = 0; start + size <= words.length; start++) {
        add(words.slice(start, start + size).join(' '));
      }
    }

    for (const id of videoTags) {
      const current = counts.get(id);
      if (current) current.count++;
      else {
        const source = id === tagId(video.channel_title ?? '') ? video.channel_title : id;
        counts.set(id, { id, name: tagLabel(source), count: 1 });
      }
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count || b.name.length - a.name.length || a.name.localeCompare(b.name))
    .slice(0, MAX_TAGS);
}
