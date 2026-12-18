const mongoose = require("mongoose")

const memberPaymentLog = new mongoose.Schema({
    // unique => the database itself guarantees a membership can be paid only once
    member_log_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'membership_log',
        required: true,
        unique: true
    },
    amount: {
        type: Number,
        required: true,
        min: 0
    },
    payment_method: {
        type: String,
        required: true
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
    collection: "member_payment_log"
})

module.exports = mongoose.model("member_payment_log", memberPaymentLog)