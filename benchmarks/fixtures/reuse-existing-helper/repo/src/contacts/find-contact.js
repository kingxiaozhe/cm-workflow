export function findContact(contacts, name) {
  return contacts.find(contact => contact.name === name) ?? null;
}
