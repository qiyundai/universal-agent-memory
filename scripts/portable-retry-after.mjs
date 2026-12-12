const retryFallbackMs = 5_000
const minimumRetryMs = 1_000
const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const imfDate = /^(?<weekday>[A-Z][a-z]{2}), (?<day>\d{2}) (?<month>[A-Z][a-z]{2}) (?<year>\d{4}) (?<clock>\d{2}:\d{2}:\d{2}) GMT$/u
const rfc850Date = /^(?<weekday>Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (?<day>\d{2})-(?<month>[A-Z][a-z]{2})-(?<year>\d{2}) (?<clock>\d{2}:\d{2}:\d{2}) GMT$/u
const asctimeDate = /^(?<weekday>[A-Z][a-z]{2}) (?<month>[A-Z][a-z]{2}) (?<day>\d{2}| \d) (?<clock>\d{2}:\d{2}:\d{2}) (?<year>\d{4})$/u

function parseHttpDate(value, now) {
  const date = (imfDate.exec(value) ?? rfc850Date.exec(value) ?? asctimeDate.exec(value))?.groups
  if (!date) return undefined
  const month = monthNames.indexOf(date.month)
  const day = Number(date.day)
  const [hour, minute, second] = date.clock.split(':').map(Number)
  if (month < 0 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return undefined
  let year = Number(date.year)
  const time = new Date(0)
  time.setUTCHours(hour, minute, Math.min(second, 59), 0)
  if (date.year.length === 2) {
    const limit = new Date(now)
    limit.setUTCFullYear(limit.getUTCFullYear() + 50)
    year += Math.floor(limit.getUTCFullYear() / 100) * 100
    if (time.setUTCFullYear(year, month, day) > limit.getTime()) year -= 100
  }
  const deadline = time.setUTCFullYear(year, month, day)
  if (year < 1900 || time.getUTCDate() !== day || weekdayNames[time.getUTCDay()] !== date.weekday.slice(0, 3)) return undefined
  return deadline + (second === 60 ? 1000 : 0)
}

export function retryDeadline(header, now) {
  const value = header?.trim() ?? ''
  const latest = Number.MAX_SAFE_INTEGER
  const floor = Math.min(now + minimumRetryMs, latest)
  if (/^\d+$/u.test(value)) {
    const seconds = Number(value)
    if (seconds > Math.floor((latest - now) / 1000)) return latest
    return seconds === 0 ? floor : now + seconds * 1000
  }
  const date = parseHttpDate(value, now)
  if (date === undefined) return Math.min(now + retryFallbackMs, latest)
  return date > now ? date : floor
}
