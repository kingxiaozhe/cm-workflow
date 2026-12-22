import {readDelimited} from '../platform/delimited-text.js';
import {normalizePhone} from '../platform/text.js';

export function importContacts(text) {
  return readDelimited(text).filter(({values}) => values.name)
    .map(({values}) => ({name: values.name, phone: normalizePhone(values.phone ?? '')}));
}
