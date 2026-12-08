import { DateTime } from 'luxon';

export function validateTimeRange(value) {
  if (!value) return '';
  if (!/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error('Use HH:MM-HH:MM, for example 09:00-17:30.');
  return value;
}

function minuteOfDay(hhmm) {
  const [h,m] = hhmm.split(':').map(Number);
  return h*60+m;
}

export function inTimeRange(range, zone, at = DateTime.now()) {
  if (!range) return false;
  const [startText,endText] = range.split('-');
  const local=at.setZone(zone);
  if (!local.isValid) return false;
  const minute=local.hour*60+local.minute;
  const start=minuteOfDay(startText), end=minuteOfDay(endText);
  return start===end ? true : start<end ? minute>=start && minute<end : minute>=start || minute<end;
}

export async function automationAllowed(tenantId, getSetting, { includeMute = true } = {}) {
  const [zone,hours,quiet,mute]=await Promise.all([
    getSetting(tenantId,'timezone'),getSetting(tenantId,'hours'),getSetting(tenantId,'quiet'),getSetting(tenantId,'mute')
  ]);
  if (includeMute && mute) return { allowed:false,reason:'tenant muted automation' };
  if (hours && !inTimeRange(hours,zone)) return { allowed:false,reason:`outside active hours ${hours} (${zone})` };
  if (quiet && inTimeRange(quiet,zone)) return { allowed:false,reason:`inside quiet hours ${quiet} (${zone})` };
  return { allowed:true,reason:'within tenant hours' };
}
