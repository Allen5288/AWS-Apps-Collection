const Post = require('../models/post.model');
const Comment = require('../models/comment.model');
const ForbiddenException = require('../exceptions/forbidden.exception');

const createComment = async (req, res, next) => {
  const { content, post: postId } = req.body;
  try {
    const post = await Post.findByIdOrFail(postId);
    const comment = new Comment({
      content,
      post: post._id,
      user: req.user._id,
    });
    await comment.save();
    // TODO: increment post's comment count
    res.status(201).json({ success: true, data: comment });
  } catch (e) {
    next(e);
  }
};
const updateCommentById = async (req, res, next) => {
  try {
    const comment = await Comment.findByIdOrFail(req.params.id);
    checkUserOwnsComment(comment, req.user._id);
    if (typeof req.body.content === 'string') {
      comment.content = req.body.content;
    }
    await comment.save();
    res.json({
      success: true,
      data: comment,
    });
  } catch (e) {
    next(e);
  }
};
// /comments/:id
const deleteCommentById = async (req, res, next) => {
  try {
    const comment = await Comment.findByIdOrFail(req.params.id);
    checkUserOwnsComment(comment, req.user._id);
    await comment.deleteOne();
    // TODO: reduce comments count
    res.sendStatus(204);
  } catch (e) {
    next(e);
  }
};
const getCommentsByPostId = async (req, res, next) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
  const { postId } = req.query;
  try {
    await Post.findByIdOrFail(postId);
    const comments = await Comment.find({ post: postId })
      .populate('user', 'username')
      .skip((page - 1) * limit)
      .limit(limit)
      .sort({ createdAt: -1 })
      .exec();
    res.json({
      success: true,
      data: comments,
    });
  } catch (e) {
    next(e);
  }
};

const checkUserOwnsComment = (comment, userId) => {
  if (userId !== comment.user.toString()) {
    throw new ForbiddenException(
      'You do not have permission to perform this action'
    );
  }
};

module.exports = {
  createComment,
  getCommentsByPostId,
  updateCommentById,
  deleteCommentById,
};
