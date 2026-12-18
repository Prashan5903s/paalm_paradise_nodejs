const mongoose = require("mongoose");

const ApartmentLog = require("../../model/ApartmentAssignLog")
const MembershipLog = require('../../model/MembershipLog');
const MemberPaymentLog = require('../../model/MemberPaymentLog');

const {
    successResponse,
    errorResponse
} = require('../../util/response');

const PAYMENT_METHODS = ['cash', 'upi', 'card', 'bank_transfer', 'cheque'];

// GET /membership/log/data
exports.getMemberData = async (req, res, next) => {
    try {
        const userId = req.userId;

        const logs = await MembershipLog.find({
                created_by: userId
            })
            .populate({
                path: 'user_id',
                select: 'first_name last_name'
            })
            .populate({
                path: 'tower_id',
                select: 'name'
            })
            .populate({
                path: 'floor_id',
                select: 'floor_name'
            })
            .populate({
                path: 'apartment_id',
                select: 'apartment_no'
            })
            .sort({
                created_at: -1
            })
            .lean();

        const payments = await MemberPaymentLog.find({
            member_log_id: {
                $in: logs.map(l => l._id)
            }
        }).lean();
        const paymentByLog = new Map(payments.map(p => [String(p.member_log_id), p]));

        const data = logs.map(l => {
            const payment = paymentByLog.get(String(l._id));
            const user = l.user_id;

            return {
                _id: l._id,
                membership_id: l.membership_id,
                user_name: user ? `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() : '-',
                tower_name: l.tower_id?.name ?? '-',
                floor_name: l.floor_id?.floor_name ?? '-',
                apartment_no: l.apartment_id?.apartment_no ?? '-',
                is_paid: !!l.is_paid, // old records without the field count as not paid
                payment: payment ? {
                    amount: payment.amount,
                    payment_method: payment.payment_method,
                    paid_at: payment.created_at
                } : null,
                created_at: l.created_at
            };
        });

        return successResponse(res, "Member log loaded", data);
    } catch (error) {
        console.error("Error occurred:", error);
        return errorResponse(res, error, 500);
    }
};

// GET /apartment/log/data
// Full assign history (alloted / registered / resold), newest first.
exports.getApartmentAssign = async (req, res, next) => {
    try {
        const userId = req.userId;

        const logs = await ApartmentLog.find({
                created_by: userId
            })
            .populate({
                path: 'user_id',
                select: 'first_name last_name'
            })
            .populate({
                path: 'tower_id',
                select: 'name'
            })
            .populate({
                path: 'floor_id',
                select: 'floor_name'
            })
            .populate({
                path: 'apartment_id',
                select: 'apartment_no'
            })
            .sort({
                created_at: -1,
                _id: -1
            })
            .lean();

        const data = logs.map(l => {
            const user = l.user_id;

            return {
                _id: l._id,
                user_name: user ? `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() : '-',
                tower_name: l.tower_id?.name ?? '-',
                floor_name: l.floor_id?.floor_name ?? '-',
                apartment_no: l.apartment_id?.apartment_no ?? '-',
                assign_type: l.assign_type,
                assigned_at: l.assigned_at ?? l.created_at,
                created_at: l.created_at
            };
        });

        return successResponse(res, "Apartment log fetched successfully", data);
    } catch (error) {
        next(error);
    }
};

// POST /menber/payment/post/data   body: { member_log_id, amount, payment_method }
exports.postMemberPayment = async (req, res, next) => {
    try {
        const userId = req.userId;
        const {
            member_log_id,
            amount,
            payment_method
        } = req.body;

        if (!member_log_id || !mongoose.Types.ObjectId.isValid(member_log_id)) {
            return errorResponse(res, 'Invalid member log.', {}, 400);
        }

        const paidAmount = Number(amount);
        if (!Number.isFinite(paidAmount) || paidAmount <= 0) {
            return errorResponse(res, 'Please enter a valid amount.', {}, 400);
        }

        if (!PAYMENT_METHODS.includes(payment_method)) {
            return errorResponse(res, 'Please select a valid payment method.', {}, 400);
        }

        // Atomic "pay once": only flips when is_paid is not already true,
        // so two simultaneous requests cannot both succeed.
        const log = await MembershipLog.findOneAndUpdate({
            _id: member_log_id,
            created_by: userId,
            is_paid: {
                $ne: true
            }
        }, {
            $set: {
                is_paid: true,
                updated_by: userId,
                updated_at: new Date()
            }
        }, {
            new: true
        });

        if (!log) {
            const exists = await MembershipLog.exists({
                _id: member_log_id,
                created_by: userId
            });
            return errorResponse(
                res,
                exists ? 'Payment has already been made for this member.' : 'Member log not found.', {},
                exists ? 409 : 404
            );
        }

        try {
            const payment = await MemberPaymentLog.create({
                member_log_id: log._id,
                amount: paidAmount,
                payment_method,
                created_by: userId
            });

            return successResponse(res, 'Payment successful. Member approved!', {
                member_log_id: log._id,
                is_paid: true,
                payment
            });
        } catch (err) {
            // duplicate payment row already exists -> membership stays approved
            if (err.code === 11000) {
                return errorResponse(res, 'Payment has already been made for this member.', {}, 409);
            }

            // any other failure: undo the flag so the member can be paid again
            await MembershipLog.updateOne({
                _id: log._id
            }, {
                $set: {
                    is_paid: false,
                    updated_at: new Date()
                }
            });
            throw err;
        }
    } catch (error) {
        next(error);
    }
};