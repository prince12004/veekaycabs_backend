const mongoose = require('mongoose');

const AdminSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, required: true, select: false },

    role: {
      type: String,
      enum: ['super_admin', 'admin', 'tempo_admin', 'sub_admin', 'custom'],
      default: 'admin',
    },

    permissions: { type: mongoose.Schema.Types.Mixed, default: {} },

    isActive:     { type: Boolean, default: true },
    refreshToken: { type: String, select: false },
    lastLogin:    { type: Date },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Admin', AdminSchema);
