/**
 * What names and descriptions of fields say, for the rules of all formats: which of them hold money or a quantity, and
 * whether the currency or the unit is there. The exceptions come from the descriptions of real APIs.
 */

/** Words of a name: "unitPrice" and "unit_price" are "unit" and "price". */
export const words = (name: string): string[] => name.slice(0, 200).replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z\d]+/).filter((w) => w !== "");
const MONEY = new Set(["amount", "price", "cost", "fee", "balance", "subtotal"]);
/** What can follow, as in `unitPriceNet` and `amountDue`. */
const AFTER_MONEY = new Set(["net", "gross", "due", "paid", "min", "max", "before", "after", "total"]);
const CURRENCY = /(?<!con)currenc|\b(?:cents?|pence|penn(?:y|ies)|dollars?|euros?|pounds?|francs?|pesos?|yen|yuan|renminbi|rupees?|rupiah|reais|rand|lira|krone[rn]?|kron(?:a|or)|zloty|dirhams?|riyals?|shekels?|baht|ringgit|bitcoins?|satoshis?|iso[ -]?4217|(?:minor|smallest|subunit)s? (?:currency )?units?|usd|eur|gbp|jpy|cny|inr|chf|cad|aud|brl|mxn|sek|nok|dkk|pln|btc|eth)\b|[$€£¥₹₩₽₺₪฿₫₱]/i;
/** ISO 4217, in upper case as some of them are words. */
const CODES_4217 = new RegExp(`\\b(?:${"AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XCG XOF XPF YER ZAR ZMW ZWG".replaceAll(" ", "|")})\\b`);
/** Points of a loyalty card have a balance too, and a fee can be a part of an amount. */
const OTHER_UNIT = new Set(["point", "points", "miles", "stars", "percent", "percentage"]);
/** What the value itself is, and not only "including 19% VAT". */
const SAYS_OTHER_UNIT = /^\W*(?:the |an? )?(?:total )?(?:point|complexity) (?:cost|amount|balance)\b|\b(?:in|as an?|number of|amount of) (?:loyalty |reward |bonus |basis )?(?:points|miles|stars|percent(?:age)?|bytes)\b|^\W*(?:the |an? )?(?:(?:loyalty|reward|bonus|basis) points|percentage)\b/i;

/** "space_amount" is in bytes, and "days_since_low_balance" in days. */
const NAMES_OTHER = new Set(["space", "storage", "bytes", "keep", "count", "number", "quantity", "token", "tokens", "days", "hours", "minutes", "seconds"]);

/** "The ID of the price object", or "Only those with this price ID" */
const SAYS_ID = /^\W*(?:the |an? |its )?(?:unique )?(?:ids?|identifiers?|uuid)\b|\b(?:ids?|identifiers?) (?:of|for) (?:the|an?|this|its)\b|\b(?:price|cost|fee|balance|amount)(?: object)?(?:'s)? (?:ids?|identifiers?)\b/i;

/** Whether a field with this name holds an amount of money: `unitPriceNet`, and not `price_id`. */
export function isMoneyName(name: string): boolean {
  const all = words(name);
  for (let i = all.lastIndexOf("total"); i > 0 && all[i - 1] === "sub"; i = -1) all.splice(i - 1, 2, "subtotal");
  while (all.length > 1 && AFTER_MONEY.has(all.at(-1) ?? "")) all.pop();
  const last = all.at(-1) ?? "";
  // A `storage_cost` is money, whatever is stored
  return MONEY.has(last) && !all.some((w) => OTHER_UNIT.has(w) || ((last === "amount" || last === "balance") && NAMES_OTHER.has(w)));
}

export const saysNotMoney = (description: string): boolean => SAYS_OTHER_UNIT.test(description) || SAYS_ID.test(description);
export const saysCurrency = (description: string): boolean => CURRENCY.test(description) || CODES_4217.test(description);

/** What needs a unit. `quantity` mostly counts pieces, and `length`, `depth` and `temperature` mostly mean something else. */
export const MEASURES: ReadonlySet<string> = new Set(["duration", "timeout", "ttl", "interval", "weight", "distance", "volume"]);
/** Those of an image or a screen are in pixels. Next to `weight` or `depth` they are those of a parcel. */
export const SIZES: ReadonlySet<string> = new Set(["width", "height"]);
const UNIT = /\b(?:(?:milli|micro|nano)?seconds?|(?:milli|micro|nano)s|m?secs?|ms|ns|minutes?|mins|hours?|hrs?|days?|weeks?|months?|years?|(?:kilo|milli)?gram(?:me)?s?|[km]g|kgs|lbs?|pounds?|oz|ounces?|tons?|tonnes?|(?:kilo|centi|milli)?met(?:er|re)s?|[kcm]m|miles?|ft|feet|foot|inch(?:es)?|yards?|(?:milli)?lit(?:er|re)s?|ml|gallons?|cubic|pixels?|px|percent(?:age)?|decibels?|db|ticks?|frames?|blocks?|shares?|units?|uom)\b|%|(?<![a-z])[µμ]s\b|\b(?:in|unit:?) (?:[smhgl]|us|min)\b|\((?:[smhgl]|us|min)\)|\d ?(?:[mnuµμ]?s|secs?|min|[mhdgl]|[km]g|lbs?|oz|[kcm]m|ml)\b/i;
/** Says what the value counts, as in "The number of billing cycles", and not "Time to wait before the number of retries is reset". */
const COUNTS = /(?:^|[.;:(]|\b(?:in|as|is)\s)\s*(?:(?:the|total|max|min|maximum|minimum)\s+){0,3}(?:number of|count of|how many)\b/i;
export const saysUnit = (description: string): boolean => UNIT.test(description) || COUNTS.test(description);
/** These can also be a factor, or say how alike two things are. That has no unit. */
export const FACTORS: ReadonlySet<string> = new Set(["weight", "volume", "distance"]);
export const FACTOR = /\b(?:relative|similar(?:ity)?|threshold|factor|ratio|multiplier|multiplied|proportion(?:al)?|probability|importance|scor(?:e|es|ing)|rank(?:s|ed|ing)?|priority|weighted|weighting|[01](?:\.0)? ?(?:-|–|to|and|through) ?1(?:\.0|00)?)\b(?!\.?\d)/i;

/** Whether a field with this name tells the unit of the others. Not `unit_price`, `units_sold` or `business_unit`. */
export const isUnitName = (name: string): boolean => /(?:^|(?<!business|organi[sz]ation|organi[sz]ational|org) )(?:units?|uom|unit of measure(?:ment)?)$/.test(words(name).join(" "));
/** Whether a field with this name tells the currency of the others. */
export const isCurrencyName = (name: string): boolean => /(?<!con)currency/.test(name.slice(0, 100).toLowerCase().replace(/[^a-z\d]/g, ""));
/** `price_cents` */
export const namesCurrency = (name: string): boolean => CURRENCY.test(words(name).join(" "));
/** `timeout_ms` */
export const namesUnit = (name: string): boolean => UNIT.test(words(name).join(" "));

/** Parameters that say how many, in small letters without separators. */
export const LIMITS: ReadonlySet<string> = new Set(["limit", "pagelimit", "pagesize", "perpage", "maxresults", "maxitems", "maxresultcount", "size", "count", "top", "first", "take", "resultsperpage", "itemsperpage", "maxpagesize"]);
