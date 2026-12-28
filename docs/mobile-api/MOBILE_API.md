# Veekay Cabs: Mobile App API

Backend for the Android / iOS app. It implements the contract in `Veekay_Cabs_API_Contract.pdf` (15 endpoints, same names, same field names, same JSON types), so the app already installed on customers' phones keeps working with **no app update**.

## URL

| Where | Base URL |
|---|---|
| **Production** | `https://veekaycabs.com/rest_api/api/` (the same URL the app already uses) |
| Alias (old Postman collection) | `https://veekaycabs.com/rest_api/Web/` |
| Local development | `http://localhost:5000/rest_api/api/` |

The app calls `<base URL><endpoint>`, for example `https://veekaycabs.com/rest_api/api/login`. No `.php`, no trailing slash needed. Endpoint names are lowercase.

> **Going live:** `/rest_api/` is currently served by the old PHP site. The new API starts answering only after the web server (nginx) sends that path to the Node server:
> ```nginx
> location /rest_api/ {
>     proxy_pass http://127.0.0.1:5000;     # the port of veekay-backend
>     client_max_body_size 50m;             # the app sends photos as base64 (~40 MB)
>     proxy_read_timeout 120s;              # the app waits up to 2 minutes
> }
> ```
> After `nginx -t && systemctl reload nginx`, this stops the old PHP API. Switch back by removing the block.

## Rules for every request

- Method: **POST** for every endpoint, except `dashboard` which is **GET**.
- Body: raw JSON (`Content-Type: application/json`), not form-data. The user's `token` goes **in the body**, not in a header.
- Headers the app sends (accepted, not checked): `Authorization: Basic dmVla2F5Y2Ficzp2ZWVrYXljYWJzQDI0Njg=` (veekaycabs : veekaycabs@2468), `api_key: 1234`, `platform: ANDROID | IOS`, `timezone: 5`, `language: en`.
- Body size: up to **45 MB** on this API (the rest of the website API keeps its 10 MB limit).
- Rate limit: 240 requests per minute per IP.

## Response format

Every response, success or failure, is **HTTP 200** with:

```json
{ "status": 1, "message": "Some text", "data": ... }
```

- `status` is the **number** 1 (success) or 0 (failure). Never `"1"` or `true`.
- `message` is always a string. On failure the app shows it to the customer.
- `data` is the payload, or `null`. Lists are `[]` when empty, never `null`.
- Even a bad request, malformed JSON, an oversize body or an unknown endpoint returns HTTP 200 with `status: 0`. (The app shows "Internal server error" for any other HTTP code and ignores our message.)

### Types are strict
The app is written in Dart. Most fields are **strings** even when they look numeric (`"car_id": "12"`, `"price": "120"`). The only numbers are: `is_favourite`, `overall_fare` (car), `booking_id`, `city_id`, `overall_fare` and `net_payable` (checkout), plus the numbers in requests (`mobile`, `otp`, `type`, `favorite`, `payment_status`).

### Dates
- **Sent by the app:** `yy-MM-dd H:m`, India time, hour and minute **without** zero padding. 9 Dec 2026, 09:05 is `"26-12-09 9:5"`; 25 Dec 2026, 18:30 is `"26-12-25 18:30"`.
- **Returned to the app:** `YYYY-MM-DD HH:MM:SS` in India time, e.g. `"2026-12-09 09:05:00"`. Coupon `expiry` is `YYYY-MM-DD`.

### Images
Car `image` is a full URL (or a path relative to `https://veekaycabs.com/`). `full_path` and `full_path_image` are always full URLs.

### Login required
Endpoints marked **Token** need a valid `token` in the body. A missing, expired, blocked or old-PHP token returns `status 0`, `"Session expired. Please login again."`.

## Typical flow

1. `login` -> OTP arrives by SMS.
2. `verifyotp` -> save `data.token`. If `data.name` is null, `updateprofile`.
3. `uploaddoc` (Aadhaar, licence) if `documents-status` is not `Accept`.
4. `dashboard` for Home, `carslist` to search.
5. `checkcoupon` (optional) then `checkout` -> pay with Razorpay on the phone -> `booking` with `payment_status`.
6. `mybookings`, `cancelbooking`.

## Endpoints

| # | Endpoint | Method | Token | Purpose |
|---|---|---|---|---|
| 1 | [`login`](#1-login) | POST | no | Send OTP |
| 2 | [`verifyotp`](#2-verifyotp) | POST | no | Verify OTP and log in |
| 3 | [`updateprofile`](#3-updateprofile) | POST | yes | Create / update profile |
| 4 | [`uploaddoc`](#4-uploaddoc) | POST | yes | Upload Aadhaar and driving licence |
| 5 | [`dashboard`](#5-dashboard) | GET | no | Home screen data |
| 6 | [`carslist`](#6-carslist) | POST | no | Search cars |
| 7 | [`favoritelist`](#7-favoritelist) | POST | yes | Favourite cars |
| 8 | [`favorite`](#8-favorite) | POST | yes | Add / remove favourite |
| 9 | [`checkcoupon`](#9-checkcoupon) | POST | yes | Validate a coupon |
| 10 | [`checkout`](#10-checkout) | POST | yes | Create a booking (before payment) |
| 11 | [`booking`](#11-booking) | POST | yes | Payment result |
| 12 | [`mybookings`](#12-mybookings) | POST | yes | Booking history |
| 13 | [`cancelbooking`](#13-cancelbooking) | POST | yes | Cancel a booking |
| 14 | [`navigationevent`](#14-navigationevent) | POST | no | Analytics event |
| 15 | [`contactsync`](#15-contactsync) | POST | no | Phone book sync |

---

### 1. `login`

**Send OTP**   `POST {base}/login`   (no token needed)

Sends a 6-digit OTP by SMS to the customer's mobile number.

**Request fields**

| Field | Type | Required | Notes |
|---|---|---|---|
| `mobile` | number | yes | 10-digit Indian mobile, no +91 |
| `type` | number | yes | always 1 |

**Behaviour**

- `data` is ALWAYS a string of at least two words, even when `status` is 0 (the app splits it on spaces).
- The OTP is **never** returned in the response (the old API did, which let anyone log in as any number).
- Limits per mobile: one OTP every 30 seconds, 6 OTPs per 30 minutes. OTP is valid for 5 minutes.

**Example: OTP sent**

Request
```json
{
  "mobile": 9876543210,
  "type": 1
}
```
Response
```json
{
  "status": 1,
  "message": "OTP sent",
  "data": "OTP sent successfully"
}
```

**Example: Invalid mobile number**

Request
```json
{
  "mobile": 12345,
  "type": 1
}
```
Response
```json
{
  "status": 0,
  "message": "Invalid mobile number",
  "data": "Please enter a valid mobile number"
}
```

**Example: Requested again too soon**

Request
```json
{
  "mobile": 9876543210,
  "type": 1
}
```
Response
```json
{
  "status": 0,
  "message": "Please wait a few seconds before requesting another OTP",
  "data": "Please wait a few seconds before requesting another OTP"
}
```

---

### 2. `verifyotp`

**Verify OTP and log in**   `POST {base}/verifyotp`   (no token needed)

Checks the OTP. On success returns the User object including the `token` the app must send with every later request. A first-time mobile number gets an account automatically.

**Request fields**

| Field | Type | Required | Notes |
|---|---|---|---|
| `mobile` | number | yes |  |
| `otp` | number | yes | 6 digits |

**Behaviour**

- If `data.name` is `null`, the app opens **Create Profile**; otherwise Home. (New customers have no name until `updateprofile`.)
- `documents-status` is `"Accept"` only when the documents are verified; otherwise `"Pending"` or `"Reject"`.
- The same mobile number is the same account as on the website.
- Wrong OTP: `status 0`, `"Invalid OTP"`, `data: null`. After 5 wrong attempts the OTP is locked and a new one must be requested.
- The token is valid for 180 days. Tokens from the old PHP API are not accepted: the app gets `"Session expired. Please login again."`.

**Example: Wrong OTP**

Request
```json
{
  "mobile": 9876543210,
  "otp": 111111
}
```
Response
```json
{
  "status": 0,
  "message": "Invalid OTP",
  "data": null
}
```

**Example: Login (new customer: name is null -> app opens Create Profile)**

Request
```json
{
  "mobile": 9876543210,
  "otp": 123456
}
```
Response
```json
{
  "status": 1,
  "message": "Login successful",
  "data": {
    "name": null,
    "contact": "9876543210",
    "email": null,
    "address": null,
    "full_path_image": null,
    "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9…",
    "documents-status": "Pending",
    "doc1": "",
    "doc2": "",
    "license": "",
    "others": ""
  }
}
```

---

### 3. `updateprofile`

**Create / update profile**   `POST {base}/updateprofile`   (Token required)

Saves the customer's name, email, address and optional photo. Returns the updated User object.

**Request fields**

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes | max 60 characters |
| `contact` | string | no | ignored (the mobile number cannot be changed here) |
| `email` | string | no | must be a valid, unused email |
| `address` | string | no | max 100 characters |
| `full_path_image` | string|null | no | `data:image/...;base64,...` = new photo. An existing URL or `null` = keep the old photo |
| `token` | string | yes |  |
| `documents-status, doc1, doc2, license, others` | string | no | ignored |

**Behaviour**

- Rejected with a readable `message` when: name too long, bad email, email already used, address over 100 characters, or the photo is not a JPG/PNG/WEBP.

**Example: Invalid token**

Request
```json
{
  "name": "Rahul Sharma",
  "token": "old-token"
}
```
Response
```json
{
  "status": 0,
  "message": "Session expired. Please login again.",
  "data": null
}
```

**Example: Profile saved (new photo as base64)**

Request
```json
{
  "name": "Rahul Sharma",
  "contact": "9876543210",
  "email": "rahul@example.com",
  "address": "Jaipur",
  "full_path_image": "data:image/png;base64,iVBORw0KGgo…",
  "token": "<user token>",
  "documents-status": "Pending",
  "doc1": "",
  "doc2": "",
  "license": "",
  "others": ""
}
```
Response
```json
{
  "status": 1,
  "message": "Profile updated",
  "data": {
    "name": "Rahul Sharma",
    "contact": "9876543210",
    "email": "rahul@example.com",
    "address": "Jaipur",
    "full_path_image": "https://res.cloudinary.com/veekay/image/upload/profile/file1.jpg",
    "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9…",
    "documents-status": "Pending",
    "doc1": "",
    "doc2": "",
    "license": "",
    "others": ""
  }
}
```

**Example: Invalid email**

Request
```json
{
  "name": "Rahul Sharma",
  "email": "rahul@",
  "token": "<user token>"
}
```
Response
```json
{
  "status": 0,
  "message": "Please enter a valid email address",
  "data": null
}
```

---

### 4. `uploaddoc`

**Upload Aadhaar and driving licence**   `POST {base}/uploaddoc`   (Token required)

Uploads the customer's documents as base64 inside JSON. Each file key is optional; only the ones the customer picked are sent.

**Request fields**

| Field | Type | Required | Notes |
|---|---|---|---|
| `aadhar_front` | string | no | `data:image/png;base64,...` |
| `aadhar_back` | string | no |  |
| `driving_lic` | string | no |  |
| `others` | string | no | ignored |
| `token` | string | yes |  |

**Behaviour**

- The prefix is always `data:image/png;base64,` even for JPG or PDF. The **real type is detected from the file bytes**. Allowed: JPG, PNG, WEBP, PDF, DOCX. Max **10 MB per file**.
- All-or-nothing: if one file fails, none is saved.
- Uploading a document sets it back to *Pending*, so the team verifies it again (`documents-status` becomes `Pending`).
- The request body can be up to ~40 MB.

**Example: Documents uploaded (type detected from file bytes, not the prefix)**

Request
```json
{
  "aadhar_front": "data:image/png;base64,/9j/4AAQ…",
  "aadhar_back": "data:image/png;base64,iVBORw0KGgo…",
  "driving_lic": "data:image/png;base64,JVBERi0xLjQK…",
  "others": "",
  "token": "<user token>"
}
```
Response
```json
{
  "status": 1,
  "message": "Documents uploaded",
  "data": {
    "aadhar_front": "https://res.cloudinary.com/veekay/image/upload/docs/6b320eeca9ee2b30a7090769/file2.jpg",
    "aadhar_back": "https://res.cloudinary.com/veekay/image/upload/docs/6b320eeca9ee2b30a7090769/file3.jpg",
    "driving_lic": "https://res.cloudinary.com/veekay/image/upload/docs/6b320eeca9ee2b30a7090769/file4.jpg",
    "others": ""
  }
}
```

**Example: No file selected**

Request
```json
{
  "others": "",
  "token": "<user token>"
}
```
Response
```json
{
  "status": 0,
  "message": "Please select a document to upload",
  "data": null
}
```

---

### 5. `dashboard`

**Home screen data**   `GET {base}/dashboard`   (no token needed)

Cities, cars, blogs and coupons for the home screen. No body, no token.

No body, no token, no query parameters.

**Behaviour**

- `city`: active cities. `car`: all active cars (`show_top` is `"1"` for the 8 most-booked). `blog`: the 20 latest published posts. `coupon`: active **percentage** coupons only (flat-amount coupons cannot be shown by the app).
- `is_favourite` is always 0 here and `overall_fare` is 0 (no dates, no token).
- Any list can be `[]`, never `null`.

**Example: Home screen data**

Response
```json
{
  "status": 1,
  "message": "ok",
  "data": {
    "city": [
      {
        "city_id": "4",
        "short_name": "DEL",
        "name": "Delhi",
        "address": "",
        "image": "",
        "status": "1",
        "full_path": "https://veekaycabs.com/logo.png"
      }
    ],
    "car": [
      {
        "car_id": "6b320eeba9ee2b30a7090759",
        "is_favourite": 0,
        "availability": "available",
        "overall_fare": 0,
        "city": "Delhi",
        "place": "Malviya Nagar",
        "name": "Toyota Innova Crysta",
        "fuel": "Diesel",
        "seats": "7",
        "car_type": "MUV",
        "transmission": "Automatic",
        "price": "300",
        "weekend_price": "340",
        "description": "AC, Bluetooth, Airbags",
        "image": "https://res.cloudinary.com/veekay/image/upload/cars/innova.jpg",
        "home_delivery": "1",
        "show_top": "0",
        "show_hide": "1",
        "vehicle_number": "DL2CAB5678",
        "created": "2026-12-28 12:55:31",
        "status": "1",
        "hide_from": null,
        "hide_to": null,
        "sold_from": null,
        "sold_to": null,
        "refund_deposit": "10000",
        "home_delivery_charge": "500",
        "car_lat": null,
        "car_long": null,
        "hide_reason": null,
        "sold_remark": null
      }
    ],
    "blog": [
      {
        "id": "6b320eeca9ee2b30a709075d",
        "title": "Top 5 road trips from Delhi",
        "full_path_image": "https://res.cloudinary.com/veekay/image/upload/blogs/trips.jpg"
      }
    ],
    "coupon": [
      {
        "id": "6b320eeca9ee2b30a709075f",
        "name": "VEEKAY10",
        "percent": "10",
        "expiry": "2027-02-26",
        "image": "",
        "terms": "10% off on self-drive bookings",
        "min_days": "1",
        "secret": "",
        "full_path": "https://veekaycabs.com/logo.png"
      }
    ]
  }
}
```

_Lists above are cut to the first item for readability._

---

### 6. `carslist`

**Search cars**   `POST {base}/carslist`   (no token needed)

Cars with availability and the fare for the requested period. The token is optional (it only marks favourites).

**Request fields**

| Field | Type | Required | Notes |
|---|---|---|---|
| `city_id` | number | no | currently always 4; ignored |
| `start_datetime` | string | yes | `yy-MM-dd H:m` in IST, e.g. `26-12-09 9:5` |
| `end_datetime` | string | yes | same format |
| `token` | string | no |  |
| `fuel` | string | no | Petrol, Diesel, CNG. `""`/null = any |
| `seats` | string | no | 5, 6, 7 |
| `car_type` | string | no | Sedan, Hatch Back, SUV, MUV, Luxury |
| `transmission` | string | no | Mannual (also accepts Manual), Automatic |

**Behaviour**

- Filters are case-insensitive.
- `availability` is `"booked"` when a confirmed/active booking overlaps the dates, otherwise `"available"`. Booked cars are listed last.
- `overall_fare` = hours (rounded up) x hourly price (the weekend price when pickup is Saturday or Sunday). It excludes GST, delivery charge and deposit; those come in `checkout`.
- No match returns `"data": []`.

**Example: All cars for the dates**

Request
```json
{
  "city_id": 4,
  "start_datetime": "27-01-02 9:30",
  "end_datetime": "27-01-04 18:30",
  "token": "<user token>",
  "fuel": "",
  "seats": "",
  "car_type": "",
  "transmission": ""
}
```
Response
```json
{
  "status": 1,
  "message": "ok",
  "data": [
    {
      "car_id": "6b320eeba9ee2b30a7090754",
      "is_favourite": 0,
      "availability": "available",
      "overall_fare": 8550,
      "city": "Delhi",
      "place": "Malviya Nagar",
      "name": "Maruti Swift",
      "fuel": "Petrol",
      "seats": "5",
      "car_type": "Hatch Back",
      "transmission": "Manual",
      "price": "120",
      "weekend_price": "150",
      "description": "AC, Bluetooth, Airbags",
      "image": "https://res.cloudinary.com/veekay/image/upload/cars/swift.jpg",
      "home_delivery": "1",
      "show_top": "0",
      "show_hide": "1",
      "vehicle_number": "DL1CAB1234",
      "created": "2026-12-28 12:55:31",
      "status": "1",
      "hide_from": null,
      "hide_to": null,
      "sold_from": null,
      "sold_to": null,
      "refund_deposit": "5000",
      "home_delivery_charge": "500",
      "car_lat": null,
      "car_long": null,
      "hide_reason": null,
      "sold_remark": null
    }
  ]
}
```

**Example: Filtered: Petrol, 5 seats, Hatch Back, Mannual**

Request
```json
{
  "city_id": 4,
  "start_datetime": "27-01-02 9:30",
  "end_datetime": "27-01-04 18:30",
  "token": "<user token>",
  "fuel": "Petrol",
  "seats": "5",
  "car_type": "Hatch Back",
  "transmission": "Mannual"
}
```
Response
```json
{
  "status": 1,
  "message": "ok",
  "data": [
    {
      "car_id": "6b320eeba9ee2b30a7090754",
      "is_favourite": 0,
      "availability": "available",
      "overall_fare": 8550,
      "city": "Delhi",
      "place": "Malviya Nagar",
      "name": "Maruti Swift",
      "fuel": "Petrol",
      "seats": "5",
      "car_type": "Hatch Back",
      "transmission": "Manual",
      "price": "120",
      "weekend_price": "150",
      "description": "AC, Bluetooth, Airbags",
      "image": "https://res.cloudinary.com/veekay/image/upload/cars/swift.jpg",
      "home_delivery": "1",
      "show_top": "0",
      "show_hide": "1",
      "vehicle_number": "DL1CAB1234",
      "created": "2026-12-28 12:55:31",
      "status": "1",
      "hide_from": null,
      "hide_to": null,
      "sold_from": null,
      "sold_to": null,
      "refund_deposit": "5000",
      "home_delivery_charge": "500",
      "car_lat": null,
      "car_long": null,
      "hide_reason": null,
      "sold_remark": null
    }
  ]
}
```

**Example: No match -> empty list, never null**

Request
```json
{
  "city_id": 4,
  "start_datetime": "27-01-02 9:30",
  "end_datetime": "27-01-04 18:30",
  "token": "<user token>",
  "fuel": "Electric",
  "seats": "",
  "car_type": "",
  "transmission": ""
}
```
Response
```json
{
  "status": 1,
  "message": "ok",
  "data": []
}
```

_Lists above are cut to the first item for readability._

---

### 7. `favoritelist`

**Favourite cars**   `POST {base}/favoritelist`   (Token required)

The customer's favourite cars (Car objects, `is_favourite` = 1).

**Request fields**

| Field | Type | Required | Notes |
|---|---|---|---|
| `token` | string | yes |  |

**Behaviour**

- `[]` when there are none.

**Example: No favourites yet -> []**

Request
```json
{
  "token": "<user token>"
}
```
Response
```json
{
  "status": 1,
  "message": "ok",
  "data": []
}
```

**Example: Favourite cars**

Request
```json
{
  "token": "<user token>"
}
```
Response
```json
{
  "status": 1,
  "message": "ok",
  "data": [
    {
      "car_id": "6b320eeba9ee2b30a7090754",
      "is_favourite": 1,
      "availability": "available",
      "overall_fare": 0,
      "city": "Delhi",
      "place": "Malviya Nagar",
      "name": "Maruti Swift",
      "fuel": "Petrol",
      "seats": "5",
      "car_type": "Hatch Back",
      "transmission": "Manual",
      "price": "120",
      "weekend_price": "150",
      "description": "AC, Bluetooth, Airbags",
      "image": "https://res.cloudinary.com/veekay/image/upload/cars/swift.jpg",
      "home_delivery": "1",
      "show_top": "0",
      "show_hide": "1",
      "vehicle_number": "DL1CAB1234",
      "created": "2026-12-28 12:55:31",
      "status": "1",
      "hide_from": null,
      "hide_to": null,
      "sold_from": null,
      "sold_to": null,
      "refund_deposit": "5000",
      "home_delivery_charge": "500",
      "car_lat": null,
      "car_long": null,
      "hide_reason": null,
      "sold_remark": null
    }
  ]
}
```

_Lists above are cut to the first item for readability._

---

### 8. `favorite`

**Add / remove favourite**   `POST {base}/favorite`   (Token required)

Adds or removes a favourite car.

**Request fields**

| Field | Type | Required | Notes |
|---|---|---|---|
| `car_id` | string | yes | string, not number |
| `favorite` | number | yes | 1 = add, 0 = remove |
| `token` | string | yes |  |

**Behaviour**

- Adding twice is fine.

**Example: Add to favourites**

Request
```json
{
  "car_id": "6b320eeba9ee2b30a7090754",
  "token": "<user token>",
  "favorite": 1
}
```
Response
```json
{
  "status": 1,
  "message": "Updated",
  "data": null
}
```

**Example: Remove from favourites**

Request
```json
{
  "car_id": "6b320eeba9ee2b30a7090754",
  "token": "<user token>",
  "favorite": 0
}
```
Response
```json
{
  "status": 1,
  "message": "Updated",
  "data": null
}
```

---

### 9. `checkcoupon`

**Validate a coupon**   `POST {base}/checkcoupon`   (Token required)

Checks a coupon code.

**Request fields**

| Field | Type | Required | Notes |
|---|---|---|---|
| `coupon` | string | yes | case-insensitive |
| `total_booking_days` | string | no |  |
| `token` | string | yes |  |

**Behaviour**

- A valid coupon returns `status 1` with the message **exactly** `This is valid coupon`.
- Any other message (still `status 1`) is the reason it was rejected and is shown to the customer: `Invalid or expired coupon`, `Coupon usage limit reached`.
- Minimum-amount rules are applied later, in `checkout`.

**Example: Valid coupon (message must equal exactly "This is valid coupon")**

Request
```json
{
  "coupon": "VEEKAY10",
  "total_booking_days": "3",
  "token": "<user token>"
}
```
Response
```json
{
  "status": 1,
  "message": "This is valid coupon",
  "data": null
}
```

**Example: Expired coupon (status is still 1; the message is shown to the user)**

Request
```json
{
  "coupon": "EXPIRED5",
  "total_booking_days": "3",
  "token": "<user token>"
}
```
Response
```json
{
  "status": 1,
  "message": "Invalid or expired coupon",
  "data": null
}
```

---

### 10. `checkout`

**Create a booking (before payment)**   `POST {base}/checkout`   (Token required)

Checks the car is free, prices the booking and creates it as **pending**. Returns the Checkout object the pay screen needs.

**Request fields**

| Field | Type | Required | Notes |
|---|---|---|---|
| `car_id` | string | yes |  |
| `city_id` | number | no | ignored |
| `start_datetime` | string | yes | `yy-MM-dd H:m`, IST |
| `end_datetime` | string | yes |  |
| `coupon` | string|null | no |  |
| `home_delivery` | string | yes | `"1"` or `"0"` |
| `home_address` | string | if home_delivery = 1 |  |
| `token` | string | yes |  |

**Behaviour**

- `booking_id`, `city_id`, `overall_fare` and `net_payable` are **numbers**; everything else is a string. All amounts are whole rupees.
- `overall_fare` = rental fare. `net_payable` = fare - coupon + 5% GST + delivery charge + refundable deposit.
- The app shows `payable = net_payable - 5%` and lets the customer pay `payable` or `payable / 10` (10% advance). Whatever is paid, the booking's total becomes `payable`, so no 5% is left over as balance.
- Errors (`status 0`): car not available, pickup in the past, return before pickup, duration over 90 days, delivery address missing, invalid/expired coupon, coupon minimum not met.
- An unpaid checkout stays *pending* and does not appear in `mybookings`.

**Example: Booking created (pending payment)**

Request
```json
{
  "car_id": "6b320eeba9ee2b30a7090754",
  "city_id": 4,
  "start_datetime": "27-01-02 9:30",
  "end_datetime": "27-01-04 18:30",
  "coupon": "VEEKAY10",
  "home_delivery": "1",
  "home_address": "Plot 5, Malviya Nagar, Jaipur",
  "token": "<user token>"
}
```
Response
```json
{
  "status": 1,
  "message": "ok",
  "data": {
    "booking_id": 1,
    "car_id": "6b320eeba9ee2b30a7090754",
    "user_id": "6b320eeca9ee2b30a7090769",
    "city_id": 4,
    "start_datetime": "2027-01-02 09:30:00",
    "end_datetime": "2027-01-04 18:30:00",
    "name": "Maruti Swift",
    "fuel": "Petrol",
    "seats": "5",
    "car_type": "Hatch Back",
    "transmission": "Manual",
    "duration": "2 Days 9 Hours",
    "place": "Malviya Nagar",
    "image": "https://res.cloudinary.com/veekay/image/upload/cars/swift.jpg",
    "vehicle_number": "DL1CAB1234",
    "regular_price": "120",
    "weekend_price": "150",
    "overall_fare": 8550,
    "refundable_deposit": "5000",
    "coupon_applied": "VEEKAY10",
    "coupon_discount_percent": "10",
    "net_payable": 13580
  }
}
```

**Example: Car not available for these dates**

Request
```json
{
  "car_id": "6b320eeba9ee2b30a7090754",
  "city_id": 4,
  "start_datetime": "27-01-17 11:30",
  "end_datetime": "27-01-17 17:30",
  "coupon": null,
  "home_delivery": "0",
  "home_address": "",
  "token": "<user token>"
}
```
Response
```json
{
  "status": 0,
  "message": "Car is not available for selected dates",
  "data": null
}
```

**Example: Second checkout, no coupon, pickup from the office**

Request
```json
{
  "car_id": "6b320eeba9ee2b30a7090754",
  "city_id": 4,
  "start_datetime": "27-01-27 9:30",
  "end_datetime": "27-01-28 9:30",
  "coupon": null,
  "home_delivery": "0",
  "home_address": "",
  "token": "<user token>"
}
```
Response
```json
{
  "status": 1,
  "message": "ok",
  "data": {
    "booking_id": 3,
    "car_id": "6b320eeba9ee2b30a7090754",
    "user_id": "6b320eeca9ee2b30a7090769",
    "city_id": 4,
    "start_datetime": "2027-01-27 09:30:00",
    "end_datetime": "2027-01-28 09:30:00",
    "name": "Maruti Swift",
    "fuel": "Petrol",
    "seats": "5",
    "car_type": "Hatch Back",
    "transmission": "Manual",
    "duration": "1 Day",
    "place": "Malviya Nagar",
    "image": "https://res.cloudinary.com/veekay/image/upload/cars/swift.jpg",
    "vehicle_number": "DL1CAB1234",
    "regular_price": "120",
    "weekend_price": "150",
    "overall_fare": 2880,
    "refundable_deposit": "5000",
    "coupon_applied": "",
    "coupon_discount_percent": "0",
    "net_payable": 8024
  }
}
```

---

### 11. `booking`

**Payment result**   `POST {base}/booking`   (Token required)

The app calls this after Razorpay finishes.

**Request fields**

| Field | Type | Required | Notes |
|---|---|---|---|
| `payment_status` | number | yes | 1 = paid, 0 = failed |
| `booking_id` | number | yes | from `checkout` |
| `token` | string | yes |  |

**Behaviour**

- **The app's word is never trusted.** The server asks Razorpay for a captured payment with the customer's mobile number, the right amount (payable, or its 10% advance), made after the checkout and not used before.
- Found: `"Booking confirmed"` (the booking becomes *confirmed*; confirmation SMS/WhatsApp/email go out).
- Not found yet: `status 1`, `"Payment received. Your booking will be confirmed shortly"`. The server keeps checking every 2 minutes for 6 hours. After that it is marked *unverified* for the team to resolve.
- The payment must be made with the **same mobile number** the customer logged in with (Razorpay `contact`).
- `payment_status` 0 returns `status 0` with `"Payment failed. Please try again"`.
- Calling it again is safe: nothing is counted twice.

**Example: Payment failed**

Request
```json
{
  "payment_status": 0,
  "booking_id": 3,
  "token": "<user token>"
}
```
Response
```json
{
  "status": 0,
  "message": "Payment failed. Please try again",
  "data": null
}
```

**Example: Paid, but not visible at Razorpay yet (booking stays pending; confirmed automatically later)**

Request
```json
{
  "payment_status": 1,
  "booking_id": 1,
  "token": "<user token>"
}
```
Response
```json
{
  "status": 1,
  "message": "Payment received. Your booking will be confirmed shortly",
  "data": null
}
```

**Example: Paid and matched with a captured Razorpay payment**

Request
```json
{
  "payment_status": 1,
  "booking_id": 1,
  "token": "<user token>"
}
```
Response
```json
{
  "status": 1,
  "message": "Booking confirmed",
  "data": null
}
```

---

### 12. `mybookings`

**Booking history**   `POST {base}/mybookings`   (Token required)

All bookings of this customer, newest first (website bookings with the same mobile are included).

**Request fields**

| Field | Type | Required | Notes |
|---|---|---|---|
| `token` | string | yes |  |

**Behaviour**

- All fields are strings. `booking_from` / `booking_to` are `YYYY-MM-DD HH:MM:SS`; `net_paid` and `refund` are numeric strings.
- `refund` is the refundable security deposit. `net_paid` is the amount paid so far. `payment_status` is `"1"` once something is paid.
- Maximum 100 bookings. `[]` when there are none.

**Example: Booking history**

Request
```json
{
  "token": "<user token>"
}
```
Response
```json
{
  "status": 1,
  "message": "ok",
  "data": [
    {
      "booking_id": "1",
      "car_id": "6b320eeba9ee2b30a7090754",
      "car_name": "Maruti Swift",
      "fuel": "Petrol",
      "seats": "5",
      "car_type": "Hatch Back",
      "transmission": "Manual",
      "car_image": "https://res.cloudinary.com/veekay/image/upload/cars/swift.jpg",
      "place": "Malviya Nagar",
      "booking_from": "2027-01-02 09:30:00",
      "booking_to": "2027-01-04 18:30:00",
      "final_car_price": "8550",
      "refund": "5000",
      "net_paid": "12901",
      "home_delivery": "1",
      "home_delivery_charges": "500",
      "payment_status": "1"
    }
  ]
}
```

**Example: No bookings -> []**

Request
```json
{
  "token": "<user token>"
}
```
Response
```json
{
  "status": 1,
  "message": "ok",
  "data": []
}
```

_Lists above are cut to the first item for readability._

---

### 13. `cancelbooking`

**Cancel a booking**   `POST {base}/cancelbooking`   (Token required)

Cancels the customer's own booking.

**Request fields**

| Field | Type | Required | Notes |
|---|---|---|---|
| `booking_id` | string | yes | a string here, unlike `booking` |
| `token` | string | yes |  |

**Behaviour**

- Refund rule (same as the website): more than 24 hours before pickup = full amount paid; 12 to 24 hours = 50%; under 12 hours = none. The amount is recorded for the team to refund.
- Not allowed: already completed/cancelled, or in progress (`"This booking is already in progress. Please contact support to cancel"`).
- Only the customer who owns the booking can cancel it.

**Example: Booking cancelled**

Request
```json
{
  "booking_id": "1",
  "token": "<user token>"
}
```
Response
```json
{
  "status": 1,
  "message": "Booking cancelled",
  "data": null
}
```

**Example: Already cancelled**

Request
```json
{
  "booking_id": "1",
  "token": "<user token>"
}
```
Response
```json
{
  "status": 0,
  "message": "Booking cannot be cancelled",
  "data": null
}
```

---

### 14. `navigationevent`

**Analytics event**   `POST {base}/navigationevent`   (no token needed)

The app reports which screen the customer is on. Always answered with `status 1`.

**Request fields**

| Field | Type | Required | Notes |
|---|---|---|---|
| `last_event` | string | yes | `searchPage` or `checkout` |
| `token` | string | no |  |

**Behaviour**

- Nothing is stored.

**Example: Analytics event**

Request
```json
{
  "last_event": "searchPage",
  "token": "<user token>"
}
```
Response
```json
{
  "status": 1,
  "message": "ok",
  "data": null
}
```

---

### 15. `contactsync`

**Phone book sync**   `POST {base}/contactsync`   (no token needed)

The app uploads the customer's phone book as text.

**Request fields**

| Field | Type | Required | Notes |
|---|---|---|---|
| `token` | string | no |  |
| `contact_no` | string | no | Dart map as text, e.g. `{Rahul: [+91 98765 43210]}` |

**Behaviour**

- **Nothing is stored.** The call is acknowledged only. Keeping customers' contacts needs their explicit consent and a legal basis (and Play Store policy), so this is a deliberate choice.

**Example: Phone book (acknowledged, NOT stored)**

Request
```json
{
  "token": "<user token>",
  "contact_no": "{Rahul: [+91 98765 43210], Mom: [98290 00000]}"
}
```
Response
```json
{
  "status": 1,
  "message": "ok",
  "data": null
}
```

---

## Object reference (all fields)

**User** (verifyotp, updateprofile): `name`, `contact`, `email`, `address`, `full_path_image`, `token`, `documents-status` (note the hyphen), `doc1` (Aadhaar front), `doc2` (Aadhaar back), `license`, `others`. All strings or null.

**Car**: all strings except `is_favourite` (number 0/1) and `overall_fare` (number). Fields our database has no value for are `null`: `car_lat`, `car_long`, `hide_from`, `hide_to`, `sold_from`, `sold_to`, `hide_reason`, `sold_remark`.
`car_type` is shown as `Hatch Back` (the app's spelling) for hatchbacks. `price` and `weekend_price` are per hour. `refund_deposit` is the refundable security deposit. `home_delivery_charge` is the city's delivery charge.

**City**: `city_id` (always `"4"`), `short_name`, `name`, `address`, `image`, `status`, `full_path`.

**Coupon**: `id`, `name` (the code), `percent`, `expiry`, `image`, `terms`, `min_days`, `secret`, `full_path`.

## Common messages

| Message | When |
|---|---|
| `Session expired. Please login again.` | missing / invalid / old / blocked token |
| `Invalid OTP`, `OTP expired. Please request a new one`, `Too many wrong attempts. Please request a new OTP` | verifyotp |
| `Please wait a few seconds before requesting another OTP`, `Too many OTP requests. Please try again later` | login |
| `Car is not available for selected dates` | checkout |
| `Payment received. Your booking will be confirmed shortly` | booking, payment not visible at Razorpay yet |
| `Too many requests. Please try again in a minute` | rate limit |
| `The files are too large. Please select smaller photos` | body over 45 MB |

## Server settings (optional environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `MOBILE_TOKEN_DAYS` | 180 | how long a login token lasts |
| `MOBILE_CITY_ID` | 4 | the number shown as `city_id` |
| `MOBILE_BODY_LIMIT` | 45mb | max request body |
| `MOBILE_RATE_LIMIT` | 240 | requests per minute per IP |
| `MOBILE_PAYMENT_WINDOW_HOURS` | 6 | how long unmatched payments are retried |
| `MOBILE_RECONCILE` | on | set to `off` to stop the background payment check |

Needed in the server `.env`: `JWT_SECRET`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, SMS provider keys, Cloudinary keys.

## Known limits

- One city (Delhi). The app's `city_id` is not used to filter.
- Flat-amount coupons are not listed on the home screen (the app has only a percent field); they still work if typed.
- Refunds are recorded on the booking; the team pays them out.
- Payment matching depends on the Razorpay `contact` being the customer's login number. A payment made with another number stays *unverified* until the team confirms it.
- Customer documents are stored on Cloudinary the same way as on the website.

## Verification

Run on 2026-12-28 against a test database with the real server code (SMS, Razorpay and Cloudinary replaced by stand-ins). **32 responses** from all 15 endpoints, including failure cases, were checked automatically: HTTP 200, `status` number, `message` string, `data` present, every field name present, every field the exact JSON type, date formats, empty lists as `[]`, exact coupon message, no OTP in `login`. Result: **all match the contract**.

Not covered by that run: a real SMS, a real Razorpay payment, a real Cloudinary upload, and the installed app itself. Test those on a staging number before announcing.
