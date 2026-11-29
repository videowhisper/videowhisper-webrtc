'use strict';
// Compatibility at the input boundary. Published internal properties use frameRate.
function normalizeStreamingProperties(properties) {
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return {};
  const result = { ...properties };
  let selected;
  for (const key of ['frameRate', 'framerate']) {
    if (!Object.hasOwn(properties, key) || !['number', 'string'].includes(typeof properties[key])) continue;
    if (typeof properties[key] === 'string' && !/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i.test(properties[key].trim())) continue;
    const value = Number(properties[key]);
    if (Number.isFinite(value) && value > 0 && (selected === undefined || value < Number(selected))) selected = properties[key];
  }
  if (selected !== undefined) result.frameRate = selected;
  else if (!Object.hasOwn(result, 'frameRate') && Object.hasOwn(result, 'framerate')) result.frameRate = result.framerate;
  delete result.framerate;
  return result;
}
function legacyStreamProperties(properties) {
  const result = normalizeStreamingProperties(properties);
  if (Object.hasOwn(result, 'frameRate')) result.framerate = result.frameRate;
  return result;
}
module.exports = { normalizeStreamingProperties, legacyStreamProperties };
