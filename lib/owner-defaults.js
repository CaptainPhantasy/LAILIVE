// Legacy AI's own owner contact points. They are the recipients only for a
// deployment that has no company record yet; a provisioned company's notices go to
// the addresses on its record (lib/company-record.js, ownerNoticeAddresses).
// Kept in a module with no imports so the company record can read them without
// depending on the front desk.
export const OWNER_ADDRESSES = ['douglas@legacyai.space', 'douglastalley1977@gmail.com'];
export const OWNER_NUMBER = '+18123405761';

// For a reader that must stay synchronous and never mails: the email gate
// recognises the owner's own addresses with these (lib/owner-email-gate.js).
export const builtInOwnerAddresses = () => OWNER_ADDRESSES;
export const isBuiltInOwnerAddress = value => OWNER_ADDRESSES.includes(value);
