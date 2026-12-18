const mongoose = require('mongoose');

const membershipLogSchema = new mongoose.Schema({
    membership_id: {
        type: Number,
        required: true,
        unique: true
    },
    tower_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'towers'
    },
    floor_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'floors'
    },
    apartment_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'apartments',
        required: true
    },
    user_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'users',
        required: true
    },
    // false = "Not approved", true = "Approved" (set once, when the membership payment is made)
    is_paid: {
        type: Boolean,
        default: false
    },
    created_by: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'users'
    },
    updated_by: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'users',
        default: null
    },
    created_at: {
        type: Date,
        default: Date.now
    },
    updated_at: {
        type: Date,
        default: null
    }
}, {
    collection: 'membership_log'
});

membershipLogSchema.index({
    user_id: 1,
    apartment_id: 1
});

module.exports = mongoose.model('membership_log', membershipLogSchema);