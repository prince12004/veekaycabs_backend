// Terms printed on every rental agreement. Each change needs a new VERSION; an
// agreement keeps the version (and text) it was generated with.
// NOTE: starting text only — have it reviewed by a lawyer before relying on it.
const VERSION = 'v1';

const COMPANY = {
  name: 'Veekay Cabs',
  tagline: 'Self Drive Car Rentals',
  address: process.env.COMPANY_ADDRESS || 'Delhi, India',
  phone: process.env.COMPANY_PHONE || '',
  email: process.env.FROM_EMAIL || '',
  representative: process.env.COMPANY_REPRESENTATIVE || 'Authorised Signatory',
};

const TERMS = [
  ['Eligibility and documents', 'The customer confirms that the Aadhaar, PAN and driving licence details given are genuine and belong to the customer, and that the driving licence is valid for the vehicle for the whole rental period. Only the customer named in this agreement may drive the vehicle unless Veekay Cabs approves another driver in writing.'],
  ['Rental period', 'The vehicle is rented for the period shown above. A delay in return is charged at the then-current hourly rate for every hour or part of an hour, and the vehicle must be returned to the agreed location. Extending the rental needs prior approval and payment.'],
  ['Payment and security deposit', 'The rental charges, GST (where applicable) and the refundable security deposit are payable as shown above. The deposit is held as security against damage, challans, fuel, cleaning, extra kilometres, delay charges and any other dues, and the balance is returned after the vehicle is inspected on return.'],
  ['Use of the vehicle', 'The vehicle must be driven carefully and lawfully. It must not be used for racing, towing, carrying goods for hire, sub-letting, any illegal activity, or while under the influence of alcohol or drugs. Smoking and carrying prohibited items are not allowed. The vehicle must not be taken outside the permitted area without written approval.'],
  ['Condition and inspection', 'The condition, fuel level, odometer reading, accessories and documents of the vehicle recorded at delivery are accepted by the customer. Damage not recorded at delivery and found at return is the customer\'s responsibility.'],
  ['Damage, accident and theft', 'The customer must inform Veekay Cabs immediately and the police where required in case of accident, damage or theft. The customer is responsible for damage, loss and insurance excess arising during the rental period, to the extent permitted by law and the insurance policy, and for loss caused by breach of this agreement.'],
  ['Challans and fines', 'Traffic challans, tolls, parking charges and penalties incurred during the rental period are the customer\'s responsibility, even if received after the vehicle is returned, and may be recovered from the customer along with any administrative cost.'],
  ['Fuel and kilometres', 'The vehicle is delivered with the fuel level recorded at handover and must be returned with the same level; any shortfall is charged. Kilometre limits and extra-kilometre charges are as shown on the booking.'],
  ['Cancellation', 'Cancellation and refunds are governed by the cancellation policy published on the Veekay Cabs website at the time of booking.'],
  ['Termination', 'Veekay Cabs may end the rental and take back the vehicle at once if this agreement is breached, the vehicle is misused, or its safety is at risk, without refund of the rental for the unused period.'],
  ['Electronic signature and records', 'The customer agrees to sign this agreement electronically. The signature, date and time, device details, the one-time password verification and this agreement are kept as an electronic record, which the parties accept as valid under the Information Technology Act, 2000. The customer\'s documents are used only to verify identity and manage this booking.'],
  ['Governing law', 'This agreement is governed by the laws of India. The courts at Delhi have jurisdiction over any dispute arising from it.'],
];

const CONSENT_TEXT = 'I have read and understood this Rental Agreement and its terms and conditions, I confirm that the documents I provided are genuine, and I agree to sign it electronically.';

module.exports = { VERSION, COMPANY, TERMS, CONSENT_TEXT };
