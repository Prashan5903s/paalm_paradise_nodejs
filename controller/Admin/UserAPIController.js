const mongoose = require("mongoose")

const User = require('../../model/User');
const Role = require('../../model/Role');
const RoleUser = require('../../model/RoleUser');
const userService = require('../../services/userService');
const bcrypt = require('bcryptjs')
const Apartment = require('../../model/Apartment')
// const Maintenance = require('../../model/Maintenance')

const ApartmentAssignLog = require('../../model/ApartmentAssignLog');
const MembershipLog = require('../../model/MembershipLog');

const {
    encryptDeterministic,
    hashSearchField
} = require('../../util/encryption');

const {
    hash,
    normalizeEmail,
    normalizePhone
} = require('../../util/encryption');

const {
    successResponse,
    errorResponse,
    warningResponse
} = require('../../util/response');

const ASSIGN_TYPES = ['alloted', 'registered'];

// counter collection used for unique membership ids
// NOTE: separate name + collection so it never clashes with the project's existing Counter model
const MembershipCounter = mongoose.models.MembershipCounter || mongoose.model(
    'MembershipCounter',
    new mongoose.Schema({
        _id: String,
        seq: {
            type: Number,
            default: 0
        }
    }),
    'membership_counters'
);

const cleanStr = (v) => (typeof v === 'string' ? v.trim() : v);

// one row -> clean row (assign_type is omitted when invalid so the schema enum never sees null/"")
const cleanApartmentRow = (r) => {
    if (!r || typeof r !== 'object') return null;
    const row = {
        tower_id: cleanStr(r.tower_id),
        floor_id: cleanStr(r.floor_id),
        apartment_id: cleanStr(r.apartment_id),
    };
    const type = cleanStr(r.assign_type);
    if (ASSIGN_TYPES.includes(type)) row.assign_type = type;
    return row;
};

const normalizeApartmentData = (raw, body) => {
    const indexed = parseIndexedRowsFromBody(body, "apartment_data", [
        "tower_id", "floor_id", "apartment_id", "assign_type"
    ]);
    if (indexed.length) return indexed.map(cleanApartmentRow).filter(Boolean);

    if (Array.isArray(raw)) return raw.map(cleanApartmentRow).filter(Boolean);

    if (raw && typeof raw === "object") {
        const row = cleanApartmentRow(raw);
        return row ? [row] : [];
    }

    if (typeof raw === "string") {
        if (raw.trim() === "[object Object]") return [];
        const parsed = safeJSONParse(raw);
        if (Array.isArray(parsed) || (parsed && typeof parsed === "object")) {
            return normalizeApartmentData(parsed, {});
        }
        if (raw.includes("|")) {
            // "tower|floor|apt|type,tower|floor|apt|type"
            return raw.split(",").map(s => {
                const [tower, floor, apt, type] = s.split("|");
                return cleanApartmentRow({
                    tower_id: tower,
                    floor_id: floor,
                    apartment_id: apt,
                    assign_type: type
                });
            }).filter(r => r.tower_id || r.floor_id || r.apartment_id);
        }
    }
    return [];
};

// empty strings -> null for ids, drop fully empty rows, keep assign_type
const normalizeApartmentRowsShape = (rows) => {
    if (!Array.isArray(rows)) return [];
    return rows.map(r => {
        const row = {
            tower_id: (typeof r.tower_id === "string" && r.tower_id !== "") ? r.tower_id : null,
            floor_id: (typeof r.floor_id === "string" && r.floor_id !== "") ? r.floor_id : null,
            apartment_id: (typeof r.apartment_id === "string" && r.apartment_id !== "") ? r.apartment_id : null,
        };
        if (ASSIGN_TYPES.includes(r.assign_type)) row.assign_type = r.assign_type;
        return row;
    }).filter(r => r.tower_id || r.floor_id || r.apartment_id);
};

// returns an error message or null
const validateApartmentRows = async (rows, userId = null) => {
    const seen = new Set();
    for (const r of rows) {
        if (!r.apartment_id) return 'Please select an apartment in every row.';
        if (!r.assign_type) return 'Please select an assign type (alloted / registered) for every apartment.';
        if (!mongoose.Types.ObjectId.isValid(r.apartment_id)) return 'Invalid apartment selected.';
        if (seen.has(String(r.apartment_id))) return 'The same apartment is selected more than once.';
        seen.add(String(r.apartment_id));
    }
    // RULE: once an apartment is "registered" it can never go back to "alloted".
    // To change it the apartment must be removed and saved first (which deletes both logs),
    // and then it can be added again as a new assignment.
    if (userId && rows.length) {
        const ids = rows.map(r => r.apartment_id);

        // the latest assign log of each apartment is its current state (logs are history now)
        const history = await ApartmentAssignLog.find({
            user_id: userId,
            apartment_id: {
                $in: ids
            }
        }).sort({
            created_at: -1,
            _id: -1
        }).select('apartment_id assign_type').lean();

        const latestByApt = new Map();
        history.forEach(l => {
            const k = String(l.apartment_id);
            if (!latestByApt.has(k)) latestByApt.set(k, l);
        });
        const registeredLogs = [...latestByApt.values()].filter(l => l.assign_type === 'registered');

        const memberships = await MembershipLog.find({
            user_id: userId,
            apartment_id: {
                $in: ids
            }
        }).select('apartment_id').lean();

        const lockedSet = new Set([...registeredLogs, ...memberships].map(x => String(x.apartment_id)));

        // rows saved earlier on the user document only (before the logs existed)
        const savedUser = await User.findById(userId).select('apartment_data').lean();
        (savedUser?.apartment_data || []).forEach(r => {
            if (r.assign_type === 'registered' && r.apartment_id) lockedSet.add(String(r.apartment_id));
        });

        const bad = rows.find(r => lockedSet.has(String(r.apartment_id)) && r.assign_type !== 'registered');
        if (bad) {
            const apt = await Apartment.findById(bad.apartment_id).select('apartment_no').lean();
            return `Apartment ${apt?.apartment_no ?? ''} is already registered and cannot be changed back to alloted. Remove it, save, and then add it again.`;
        }
    }

    if (rows.length) {
        const taken = await Apartment.findOne({
            _id: {
                $in: rows.map(r => r.apartment_id)
            },
            assigned_to: userId ? {
                $nin: [null, userId]
            } : {
                $ne: null
            }
        }).select('apartment_no');
        if (taken) return `Apartment ${taken.apartment_no} is already assigned to another user.`;
    }
    return null;
};

const updateApartmentStatus = async (idArray, userId) => {
    // assign selected apartments
    await Apartment.updateMany({
        _id: {
            $in: idArray
        }
    }, {
        $set: {
            assigned_to: userId,
            assigned_at: Date.now(),
            status: true
        }
    });
    // free apartments this user had before but no longer has
    await Apartment.updateMany({
        assigned_to: userId,
        _id: {
            $nin: idArray
        }
    }, {
        $set: {
            assigned_to: null,
            assigned_at: null,
            status: false
        }
    });
};

// atomic, unique membership id (counter seeded from existing max)
const getNextMembershipId = async () => {
    const last = await MembershipLog.findOne().sort({
        membership_id: -1
    }).select('membership_id').lean();

    await MembershipCounter.updateOne({
        _id: 'membership_id'
    }, {
        $max: {
            seq: last?.membership_id || 0
        }
    }, {
        upsert: true
    });

    const counter = await MembershipCounter.findOneAndUpdate({
        _id: 'membership_id'
    }, {
        $inc: {
            seq: 1
        }
    }, {
        new: true
    });

    return counter.seq;
};

const createMembershipLog = async (data) => {
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            return await MembershipLog.create({
                ...data,
                membership_id: await getNextMembershipId()
            });
        } catch (err) {
            if (err.code !== 11000 || attempt === 2) throw err; // retry only on duplicate key
        }
    }
};

/**
 * Keeps ApartmentAssignLog (history), MembershipLog (current memberships) and Apartment in step
 * with the submitted rows. Assign logs are NEVER updated or deleted; the newest log of a
 * user + apartment is its current state.
 *
 * - apartment added                 -> NEW assign log (alloted | registered)
 * - alloted -> registered           -> NEW "registered" assign log (the old "alloted" log stays) + membership log
 * - apartment removed               -> NEW assign log with assign_type "resold"; membership log deleted
 * - added again after being resold  -> NEW assign log
 */
const syncApartmentAssignments = async (userId, rows, actorId) => {
    console.log('[apartment sync]', String(userId), JSON.stringify(rows));

    const wanted = rows.filter(r => r.apartment_id);
    const wantedIds = wanted.map(r => String(r.apartment_id));

    // current state = newest log per apartment
    const history = await ApartmentAssignLog.find({
        user_id: userId
    }).sort({
        created_at: -1,
        _id: -1
    }).lean();

    const latestByApt = new Map();
    history.forEach(l => {
        const k = String(l.apartment_id);
        if (!latestByApt.has(k)) latestByApt.set(k, l);
    });

    // 1. removed apartments -> new "resold" log (once), membership ends
    for (const [aptId, latest] of latestByApt) {
        if (wantedIds.includes(aptId) || latest.assign_type === 'resold') continue;

        await ApartmentAssignLog.create({
            user_id: userId,
            apartment_id: latest.apartment_id,
            tower_id: latest.tower_id,
            floor_id: latest.floor_id,
            assign_type: 'resold',
            assigned_at: new Date(),
            created_by: actorId
        });
    }
    await MembershipLog.deleteMany({
        user_id: userId,
        apartment_id: {
            $nin: wantedIds
        }
    });

    // 2. added / upgraded apartments -> always a NEW log
    for (const row of wanted) {
        const latest = latestByApt.get(String(row.apartment_id));
        const isActive = !!latest && latest.assign_type !== 'resold';

        const sameType = isActive && latest.assign_type === row.assign_type;
        const downgrade = isActive && latest.assign_type === 'registered' && row.assign_type === 'alloted'; // blocked by validation

        if (!sameType && !downgrade) {
            await ApartmentAssignLog.create({
                user_id: userId,
                apartment_id: row.apartment_id,
                tower_id: row.tower_id,
                floor_id: row.floor_id,
                assign_type: row.assign_type,
                assigned_at: new Date(),
                created_by: actorId
            });
        }

        if (row.assign_type === 'registered') {
            const key = {
                user_id: userId,
                apartment_id: row.apartment_id
            };
            const membership = await MembershipLog.findOne(key);
            if (!membership) {
                await createMembershipLog({
                    ...key,
                    tower_id: row.tower_id,
                    floor_id: row.floor_id,
                    created_by: actorId
                });
            }
        }
    }

    // 3. apartment collection (assigned_to / status)
    await updateApartmentStatus(wantedIds, userId);
};

const normalizeCameras = (raw, body) => {
    const indexed = parseIndexedRowsFromBody(body, "cameras", ["title", "ip"]);
    if (indexed.length) return indexed;

    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === "object") return [raw];

    if (typeof raw === "string") {
        if (raw.trim() === "[object Object]") return [];
        const parsed = safeJSONParse(raw);
        if (Array.isArray(parsed)) return parsed;
        if (parsed && typeof parsed === "object") return [parsed];

        if (raw.includes("|")) {
            return raw.split(",").map(s => {
                const [title, ip] = s.split("|");
                return {
                    title: (title || "").trim(),
                    ip: (ip || "").trim()
                };
            }).filter(c => c.title || c.ip);
        }
        return [];
    }
    return [];
};

const pick = (obj, fields) => Object.fromEntries(fields.map(key => [key, obj[key]]));

exports.getCompanyIndexAPI = async (req, res, next) => {

    const userId = req.userId;
    const company = await User.find({
        created_by: userId,
        user_type: {
            $ne: "4"
        }
    });

    res.status(200).json({
        'status': 'Success',
        'statusCode': 200,
        'message': 'Data successfully fetched!',
        data: {
            company,
        }
    });
}

// --- helpers ---
const sanitizeObjectIds = (data, objectIdFields) => {
    // If data[field] is "", undefined or null -> set to null
    // If data[field] is an array of objects -> sanitize each object's fields too (common for apartment_data)
    objectIdFields.forEach(f => {
        if (!(f in data)) return;

        const v = data[f];
        if (v === "" || v === undefined || v === null) {
            data[f] = null;
            return;
        }

        // If string that looks like "null" or "undefined"
        if (typeof v === "string" && (v.trim() === "" || v.trim().toLowerCase() === "null" || v.trim().toLowerCase() === "undefined")) {
            data[f] = null;
            return;
        }

        // If array of objects, sanitize inner fields that look like object ids
        if (Array.isArray(v)) {
            data[f] = v.map(item => {
                if (item && typeof item === "object") {
                    const copy = {
                        ...item
                    };
                    Object.keys(copy).forEach(k => {
                        if (copy[k] === "" || copy[k] === undefined || copy[k] === null) copy[k] = null;
                    });
                    return copy;
                }
                return item;
            });
        }
    });
};

// Utility: safe JSON parse
const safeJSONParse = (s) => {
    try {
        return JSON.parse(s);
    } catch {
        return null;
    }
};

// parse indexed multipart like apartment_data[0][tower_id]
const parseIndexedRowsFromBody = (body, baseName, fields) => {
    const map = new Map(); // idx -> object
    for (const key of Object.keys(body)) {
        const regex = new RegExp(`^${baseName}\\[(\\d+)]\\[(.+)]$`); // e.g. apartment_data[0][tower_id]
        const m = key.match(regex);
        if (!m) continue;
        const idx = Number(m[1]);
        const field = m[2];
        if (fields && !fields.includes(field)) continue; // optional filter of allowed subfields
        const item = map.get(idx) || {};
        item[field] = body[key];
        map.set(idx, item);
    }
    if (map.size === 0) return [];
    return [...map.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => v)
        .filter(v => v && Object.keys(v).length);
};

// --- createUserAPI ---
exports.createUserAPI = async (req, res, next) => {
    try {
        const userId = req.userId;

        const imageUrl = req.file?.filename ? `/img/user-profile/${req.file.filename}` : '';

        const allowedFields = [
            'first_name', 'first_name_search', 'last_name', 'email', 'country_id', 'state_id',
            'city_id', 'address', 'status', 'phone', 'dob', 'website', 'floor_id', 'apartment_id', 'no_of_members',
            'pincode', 'designation_id', 'urn_no', 'idfa_code', 'department_id', 'cameras', 'no_of_pets', 'vehicle_data',
            'qnap_username', 'qnap_password', 'sip_extension', 'user_type', 'apartment_data',
            'application_no', 'licence_no', 'tower_id', 'employee_type', 'participation_type_id',
            'user_code'
        ];

        const toBool = v => {
            if (typeof v === 'boolean') return v;
            if (typeof v === 'string') return v.toLowerCase() === 'true';
            return !!v;
        };

        const userExists = await User.findOne({
            email_hash: hash(normalizeEmail(req.body.email)),
            company_id: userId,
            user_type: {
                $ne: "4"
            }
        });
        if (userExists) return errorResponse(res, 'This email already been taken!', {}, 400);

        const phoneExists = await User.findOne({
            phone_hash: hash(normalizePhone(req.body.phone)),
            company_id: userId,
            user_type: {
                $ne: "4"
            }
        });
        if (phoneExists) return errorResponse(res, 'This phone already been taken!', {}, 400);

        const userData = pick(req.body, allowedFields);
        userData.status = toBool(userData.status);

        if (!("sip_extension" in userData) || userData.sip_extension == null) {
            userData.sip_extension = "";
        }

        userData.cameras = normalizeCameras(req.body.cameras, req.body)
            .map(c => ({
                title: typeof c?.title === 'string' ? c.title.trim() : '',
                ip: typeof c?.ip === 'string' ? c.ip.trim() : ''
            }))
            .filter(c => c.title || c.ip);

        // apartment rows (includes assign_type)
        userData.apartment_data = normalizeApartmentRowsShape(
            normalizeApartmentData(req.body.apartment_data, req.body)
        );

        const apartmentError = await validateApartmentRows(userData.apartment_data);
        if (apartmentError) return errorResponse(res, apartmentError, {}, 400);

        sanitizeObjectIds(userData, [
            "floor_id", "apartment_id", "designation_id",
            "department_id", "tower_id", "participation_type_id",
            "country_id", "state_id", "city_id"
        ]);

        if (!req.body.password) return errorResponse(res, 'Password is required', {}, 400);
        const hashedPassword = await bcrypt.hash(req.body.password, 12);

        let processedCodes = [];
        if (req.body.user_code != undefined) {
            const result = await processEmployeeCodesForUser({
                rawCodes: req.body.user_code,
                userId: null,
                existingUser: null
            });
            if (!result.success) return errorResponse(res, result.message, {}, 400);
            processedCodes = result.codes;
        }

        const user = new User({
            ...userData,
            photo: imageUrl,
            password: hashedPassword,
            company_id: userId,
            master_company_id: userId,
            parent_company_id: userId,
            created_by: userId,
            codes: processedCodes
        });
        await user.save();

        // assign logs + membership logs + apartment status
        await syncApartmentAssignments(user._id, userData.apartment_data, userId);

        const roles = Array.isArray(req.body.roles) ?
            req.body.roles :
            typeof req.body.roles === 'string' && req.body.roles.trim().length ?
            req.body.roles.split(',').map(r => r.trim()) : [];

        if (roles.length) {
            const roleDocs = await Role.find({
                _id: {
                    $in: roles
                }
            });
            if (roleDocs.length) {
                await RoleUser.insertMany(roleDocs.map(role => ({
                    user_id: user._id,
                    role_id: role._id,
                    assigned_by: userId
                })));
            }
        }

        return successResponse(res, 'User created successfully!', user);
    } catch (error) {
        next(error);
    }
};

const processEmployeeCodesForUser = async ({
    rawCodes,
    userId,
    existingUser = null
}) => {
    let parsedCodes = [];
    try {
        parsedCodes = rawCodes;
        if (!Array.isArray(parsedCodes)) {
            parsedCodes = [parsedCodes];
        }
    } catch {
        return {
            success: true,
            codes: existingUser?.codes || []
        };
    }

    if (parsedCodes.length === 0) {
        return {
            success: true,
            codes: existingUser?.codes || []
        };
    }


    const normalizedCodes = parsedCodes
        .map(code => (code != null ? String(code).trim() : ''))
        .filter(Boolean);

    const duplicateUsers = await User.find({
        user_type: {
            $ne: "4"
        },
        'codes.code': {
            $in: normalizedCodes
        }
    }).select('codes');

    const foundCodes = new Set();
    for (const user of duplicateUsers) {
        user.codes.forEach(c => {
            const codeLower = c.code;
            if (normalizedCodes.includes(codeLower)) {
                foundCodes.add(codeLower);
            }
        });
    }
    if (foundCodes.size > 0) {
        return {
            success: false,
            message: 'Duplicate employee ID(s) found in other users.',
            duplicates: Array.from(foundCodes)
        };
    }

    // Map existing codes for quick lookup
    const existingCodesMap = new Map(
        (existingUser?.codes || []).map(c => [c.code.toLowerCase(), c])
    );

    // Mark all existing codes inactive
    const updatedExistingCodes = (existingUser?.codes || []).map(codeObj => ({
        ...codeObj.toObject ? codeObj.toObject() : codeObj, // convert mongoose doc to plain object if needed
        type: 'inactive',
    }));

    // Add new codes as active only if they don't already exist
    for (const code of normalizedCodes) {
        if (!existingCodesMap.has(code)) {
            updatedExistingCodes.push({
                code,
                issued_on: new Date(),
                type: 'active',
            });
        } else {
            // If code exists, mark it active (override inactive)
            const index = updatedExistingCodes.findIndex(c => c.code.toLowerCase() === code);
            if (index !== -1) {
                updatedExistingCodes[index].type = 'active';
            }
        }
    }

    return {
        success: true,
        codes: updatedExistingCodes
    };
};

// --- updateUserAPI ---
exports.updateUserAPI = async (req, res, next) => {
    try {
        const userId = req.params.id;
        const currentUser = req.userId;

        const existingUser = await User.findById(userId);
        if (!existingUser) return errorResponse(res, "User not found", {}, 404);

        const existingUserEmail = await User.findOne({
            email_hash: hash(normalizeEmail(req.body.email)),
            company_id: currentUser,
            _id: {
                $ne: userId
            }
        });
        if (existingUserEmail) return errorResponse(res, "This email already been taken!", {}, 400);

        const existingUserPhone = await User.findOne({
            phone_hash: hash(normalizePhone(req.body.phone)),
            company_id: currentUser,
            _id: {
                $ne: userId
            }
        });
        if (existingUserPhone) return errorResponse(res, "This phone already been taken!", {}, 400);

        const imageUrl = req.file?.filename ? `/img/user-profile/${req.file.filename}` : undefined;

        const allowedFields = [
            "first_name", "first_name_search", "last_name", "email", "country_id", "state_id",
            "city_id", "address", "status", "phone", "dob", "website", "floor_id", "apartment_id",
            "pincode", "designation_id", "urn_no", "idfa_code", "department_id", "cameras", 'no_of_members',
            "qnap_username", "qnap_password", "sip_extension", "apartment_data", 'no_of_pets', 'vehicle_data',
            "application_no", "licence_no", "tower_id", "employee_type", "participation_type_id",
            "user_code"
        ];

        const updateData = pick(req.body, allowedFields);

        if (!("sip_extension" in updateData) || updateData.sip_extension == null) {
            updateData.sip_extension = "";
        }

        if ("cameras" in req.body || Object.keys(req.body).some(k => k.startsWith("cameras["))) {
            updateData.cameras = normalizeCameras(req.body.cameras, req.body)
                .map(c => ({
                    title: typeof c?.title === "string" ? c.title.trim() : "",
                    ip: typeof c?.ip === "string" ? c.ip.trim() : ""
                }))
                .filter(c => c.title || c.ip);
        }

        // ALWAYS normalise + sync apartments on edit.
        // When every row is removed the form sends no apartment_data key, which means "no apartments".
        updateData.apartment_data = normalizeApartmentRowsShape(
            normalizeApartmentData(req.body.apartment_data, req.body)
        );

        const apartmentError = await validateApartmentRows(updateData.apartment_data, userId);
        if (apartmentError) return errorResponse(res, apartmentError, {}, 400);

        sanitizeObjectIds(updateData, [
            "floor_id", "apartment_id", "designation_id",
            "department_id", "tower_id", "participation_type_id",
            "country_id", "state_id", "city_id"
        ]);

        if (req.body.password) {
            updateData.password = await bcrypt.hash(req.body.password, 12);
        }

        if (req.body.user_code !== undefined) {
            const result = await processEmployeeCodesForUser({
                rawCodes: req.body.user_code,
                userId,
                existingUser
            });
            if (result.success) updateData.codes = result.codes;
        }

        if (imageUrl) updateData.photo = imageUrl;

        const roles = Array.isArray(req.body.roles) ?
            req.body.roles :
            typeof req.body.roles === "string" && req.body.roles.trim().length ?
            req.body.roles.split(",").map(r => r.trim()) : [];

        await RoleUser.deleteMany({
            user_id: userId
        });
        if (roles.length > 0) {
            await RoleUser.insertMany(roles.map(roleId => ({
                user_id: userId,
                role_id: roleId,
                assigned_by: currentUser
            })));
        }

        updateData.updated_by = currentUser;

        const updatedUser = await User.findByIdAndUpdate(userId, updateData, {
            new: true,
            runValidators: true
        });
        if (!updatedUser) return errorResponse(res, "User not found", {}, 400);

        // sync only after the user document saved successfully
        await syncApartmentAssignments(updatedUser._id, updateData.apartment_data, currentUser);

        return successResponse(res, `${updatedUser.first_name} account changes saved!`, updatedUser);
    } catch (error) {
        next(error);
    }
};

exports.attachNewUserCodeAPI = async (req, res, next) => {
    try {
        const userId = req.params.id; // assuming user ID is passed in URL
        const existingUser = await User.findById(userId);

        const updateData = {};

        // Handle employee_codes from string
        if (req.body.user_code != undefined) {
            const result = await processEmployeeCodesForUser({
                rawCodes: req.body.user_code,
                userId,
                existingUser
            });

            if (!result.success) {
                return errorResponse(res, result.message, {}, 400);
            } else {
                updateData.codes = result.codes;
            }
        }

        updateData.updated_by = req.userId;
        const updatedUser = await User.findByIdAndUpdate(userId, updateData, {
            new: true,
            runValidators: true
        });

        if (!updatedUser) {
            return errorResponse(res, "User not found", {}, 400);
        }

        return successResponse(res, "New Employee ID added as Active status.", {
            codes: updatedUser.codes,
            emp_id: updatedUser.emp_id
        });
    } catch (error) {
        next(error);
    }
};

exports.markActiveUserCodeAPI = async (req, res, next) => {
    try {

        const userId = req.params.id;
        const index = parseInt(req.body.index); // Ensure index is an integer

        const existingUser = await User.findById(userId);
        if (!existingUser || !Array.isArray(existingUser.codes)) {
            return errorResponse(res, `User or codes not found`, {}, 400);
        }

        const currentCode = existingUser.codes[index];
        if (!currentCode) {
            return errorResponse(res, `Code at index ${index} not found`, {}, 400);
        }

        // Flip 'type' to 'active'
        existingUser.codes[index].type = 'active';

        existingUser.codes = existingUser.codes.map((code, i) => ({
            ...code,
            type: i === index ? 'active' : 'inactive'
        }));

        await existingUser.save();

        return successResponse(res, `Employee ID changed for ${existingUser.first_name}`, {
            codes: existingUser.codes
        });
    } catch (error) {
        next(error);
    }
};

exports.updateStatusAPI = async (req, res, next) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) {
            return errorResponse(res, `User not found`, {}, 400);
        }

        user.status = req.body.status;
        await user.save();

        return successResponse(res, `${user.first_name} account status marked as ${(user.status ? 'Active' : 'Inactive')} `, {
            current_status: user.status
        });
    } catch (error) {
        next(error);
    }
};

exports.checkEmailCompanyAPI = async (req, res, next) => {
    const email = req.params.email;
    const id = req.params.id;

    const query = {
        email: email
    };
    if (id && id !== 'null' && id !== 'undefined') {
        query._id = {
            $ne: id
        };
    }

    const userExist = await User.findOne(query);
    res.json({
        exists: !!userExist
    }); // returns { exists: true } or { exists: false }
};

exports.editAPI = async (req, res, next) => {
    try {
        const userId = req.userId;
        const user = await User.findOne({
            _id: req.params.id,
            user_type: {
                $ne: "4"
            },
            created_by: userId
        }).populate({
            path: 'roles'
        });

        if (!user) {
            return errorResponse(res, 'User not found!', {}, 400);
        }

        const result = user.toJSON();

        // Use the assign log as a fallback / source for assign_type so the edit form always has rows
        const logs = await ApartmentAssignLog.find({
            user_id: user._id
        }).sort({
            created_at: -1,
            _id: -1
        }).lean();

        // newest log per apartment = current state; "resold" apartments are no longer the user's
        const latestLogByApt = new Map();
        logs.forEach(l => {
            const k = String(l.apartment_id);
            if (!latestLogByApt.has(k)) latestLogByApt.set(k, l);
        });
        const currentLogs = [...latestLogByApt.values()].filter(l => l.assign_type !== 'resold');
        const typeByApartment = new Map(currentLogs.map(l => [String(l.apartment_id), l.assign_type]));

        const idStr = (v) => (v ? String(v) : '');

        const rows = (Array.isArray(result.apartment_data) && result.apartment_data.length) ?
            result.apartment_data.map(r => ({
                tower_id: idStr(r.tower_id),
                floor_id: idStr(r.floor_id),
                apartment_id: idStr(r.apartment_id),
                assign_type: r.assign_type || typeByApartment.get(String(r.apartment_id)) || ''
            })) :
            currentLogs.map(l => ({
                tower_id: idStr(l.tower_id),
                floor_id: idStr(l.floor_id),
                apartment_id: idStr(l.apartment_id),
                assign_type: l.assign_type
            }));

        // The Apartment document is the source of truth for its tower / floor / number.
        // This repairs rows whose saved tower/floor don't match the apartment.
        const aptIds = rows.map(r => r.apartment_id).filter(id => id && mongoose.Types.ObjectId.isValid(id));
        const apts = aptIds.length ?
            await Apartment.find({
                _id: {
                    $in: aptIds
                }
            }).select('apartment_no tower_id floor_id').lean() : [];
        const aptMap = new Map(apts.map(a => [String(a._id), a]));

        result.apartment_data = rows.map(r => {
            const apt = aptMap.get(r.apartment_id);
            return {
                ...r,
                tower_id: apt ? idStr(apt.tower_id) : r.tower_id,
                floor_id: apt ? idStr(apt.floor_id) : r.floor_id,
                apartment_no: apt?.apartment_no ?? ''
            };
        });

        return successResponse(res, "User loaded", result);
    } catch (error) {
        console.error("Error occurred:", error);
        return errorResponse(res, error, 500);
    }
};

exports.updatePasswordAPI = async (req, res, next) => {
    try {
        const userId = req.params.id; // assuming user ID is passed in URL
        const currentUser = req.userId;

        const updateData = {};
        updateData.updated_by = currentUser;

        // Optional password update
        if (req.body.password) {
            updateData.password = await bcrypt.hash(req.body.password, 12);
        }

        const updatedUser = await User.findByIdAndUpdate(userId, updateData, {
            new: true,
            runValidators: true
        });

        if (!updatedUser) {
            return errorResponse(res, "User not found", {}, 400);
        }

        return successResponse(res, "Password updated successfully!", updatedUser._id);
    } catch (error) {
        next(error);
    }
}

exports.deleteAPI = async (req, res, next) => {
    try {
        const user_id = req.params.id;

        const user = await User.findOne({
            _id: user_id,
            user_type: {
                $ne: "4"
            }
        });
        if (!user) return warningResponse(res, "User not found.", {}, 404);

        await Apartment.updateMany({
            assigned_to: user_id
        }, {
            $set: {
                status: false,
                assigned_at: null,
                assigned_to: null
            }
        });
        // log every active apartment as "resold", end memberships (history is kept)
        await syncApartmentAssignments(user._id, [], req.userId);

        await user.deleteOne();
        return successResponse(res, "User deleted successfully!", {}, 200);
    } catch (err) {
        return errorResponse(res, "Failed to delete user", err, 500);
    }
};

exports.searchUserAPI = async (req, res, next) => {
    try {
        const userId = req.userId;
        const user = await User.findOne({
            email_hash: hash(normalizeEmail('alok@gmail.com'))
        });

        return successResponse(res, "Data loaded", user);
    } catch (error) {
        console.error("Error occurred:", error);
        return errorResponse(res, error, 500);
    }
};

exports.importAPI = async (req, res, next) => {
    try {

        const userId = req.userId;

        const {
            chunk,
            roles
        } = req.body;
        if (!Array.isArray(chunk)) {
            return errorResponse(res, 'Invalid data format', {}, 400);
        }
        const response = await userService.importUsers(res, userId, chunk, roles);

        return successResponse(res, "Data loaded", response);
    } catch (error) {
        console.error("Error occurred:", error);
        return errorResponse(res, error, 500);
    }
};

exports.getUserStatsAPI = async (req, res, next) => {
    try {
        const userId = req.userId;
        const response = await userService.getUserStats(userId);
        return successResponse(res, "Data loaded", response);
    } catch (error) {
        console.error("Error occurred:", error);
        return errorResponse(res, error, 500);
    }
};