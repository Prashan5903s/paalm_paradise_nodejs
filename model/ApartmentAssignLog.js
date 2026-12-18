const mongoose = require('mongoose');

const apartmentAssignLogSchema = new mongoose.Schema({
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
    assigned_at: {
        type: Date,
        default: Date.now
    },
    assign_type: {
        type: String,
        enum: ['alloted', 'registered', "resold"],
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
    collection: 'apartment_assign_log'
});

apartmentAssignLogSchema.index({
    user_id: 1,
    apartment_id: 1
});

module.exports = mongoose.model('ApartmentAssignLog', apartmentAssignLogSchema);