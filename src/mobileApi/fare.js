const GST_RATE = 0.05;

const generateBookingId = () => {
  const ts = Date.now().toString().slice(-6);
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `VK${ts}${rand}`;
};

const calculateCouponDiscount = (coupon, bookingFare) => {
  if (coupon.discountType === 'percentage') {
    const disc = (bookingFare * coupon.discountValue) / 100;
    return coupon.maxDiscount ? Math.min(disc, coupon.maxDiscount) : disc;
  }
  return Math.min(coupon.discountValue, bookingFare);
};

const calculateFare = (car, startTime, endTime, doorstepDelivery = false, coupon = null, cityDeliveryCharge = 500) => {
  const hours = Math.ceil((new Date(endTime) - new Date(startTime)) / (1000 * 60 * 60));
  const isWeekend = [0, 6].includes(new Date(startTime).getDay());
  const rate = isWeekend ? car.weekendPrice : car.regularPrice;
  const bookingFare = hours * rate;
  const doorstepCharge = doorstepDelivery ? (cityDeliveryCharge || 500) : 0;
  const discountAmount = coupon ? Math.round(calculateCouponDiscount(coupon, bookingFare)) : 0;
  const gst = Math.round((bookingFare - discountAmount) * GST_RATE);
  const totalAmount = bookingFare + gst + doorstepCharge - discountAmount + car.securityDeposit;
  const tokenAmount = Math.round(totalAmount * 0.25);
  const balanceDue = totalAmount - tokenAmount;
  return { hours, rate, bookingFare, gst, doorstepCharge, discountAmount, totalAmount, tokenAmount, balanceDue };
};

// What the app shows on its pay screen: net_payable minus 5% (integer maths).
const payableOf = (netPayable) => netPayable - Math.floor((netPayable * 5) / 100);

module.exports = { generateBookingId, calculateFare, calculateCouponDiscount, payableOf, GST_RATE };
